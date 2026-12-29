/**
 * SUP-5 proactive agents — WHAT a pass may read, and the bounded reads.
 *
 * AVAILABILITY. A source (mail, calendar, documents) is offered only when one
 * of its providers is CONNECTED for the owner AND the agent's tool groups keep
 * that connector (an agent narrowed away from Google never scans Gmail — the
 * same tighten-only rule as its runs). Google: a connected account. Microsoft
 * 365: the instance is configured and the feature (mail / calendar / files)
 * is admin-allowed, granted and not switched off by the owner.
 *
 * BOUNDED READS. Every read is capped and time-windowed (PROACTIVE_LIMITS):
 * received mail since the last pass (at most 72 h back, 20 messages), sent
 * mail over 14 days (12), up to 4 full bodies (1,500 characters each, unread
 * first); events in the next 48 h (15); documents changed in the last 7 days
 * (10) and up to 3 document texts (3,000 characters each). The readers go
 * through the connectors' own read paths (google-mcp.ts — the Google MCP
 * container; Microsoft Graph via graph-client.ts with the AGT-3 per-tool
 * resolution), never the agent's tool executor.
 *
 * Nothing here logs content: failures log the provider and the operation only.
 *
 * The text parsers read the google-mcp container's own list formats
 * (google-mcp/src/tools/gmail.ts, calendar.ts, drive.ts). They are pure.
 */

import { createHash } from 'crypto';
import logger from '../../../../utils/logger';
import { normalizeAssistantToolGroups } from '../../assistants/assistant-tools';
import { PROACTIVE_LIMITS, PROACTIVE_SOURCES, type ProactiveProvider, type ProactiveSource } from './proactive-limits';
import { isPlatformSystemMailbox, platformSystemMailboxAddresses } from '../../email/system-mailbox';
import { isGoogleAuthReadFailure, warnProactiveAuthReadOnce } from './proactive-read-warn';

// ── Items ────────────────────────────────────────────────────────────────────

export interface MailItem {
  type: 'mail';
  ref: string;
  provider: ProactiveProvider;
  source: 'gmail' | 'outlook';
  /** The provider's message id (the reply / draft handle). */
  messageId: string;
  /** Stable per conversation: Outlook's conversationId, else a hash of the subject + participants. */
  threadKey: string;
  folder: 'inbox' | 'sent';
  subject: string;
  /** Display form, e.g. "Dana Lee <dana@x.com>". */
  from: string;
  fromAddress: string | null;
  toAddresses: string[];
  date: Date | null;
  snippet: string;
  unread: boolean;
  /** The connected account it came from (Google label), for the draft. */
  account?: string;
  link?: string;
  body?: string;
}

export interface EventItem {
  type: 'event';
  ref: string;
  provider: ProactiveProvider;
  source: 'google_calendar' | 'outlook_calendar';
  eventId: string;
  title: string;
  start: Date | null;
  startText: string;
  end: string;
  attendees: string[];
  organizer: string;
  location: string;
  note: string;
  link?: string;
}

export interface DocItem {
  type: 'doc';
  ref: string;
  provider: ProactiveProvider;
  source: 'google_drive' | 'onedrive';
  fileId: string;
  name: string;
  kind: string;
  modified: Date | null;
  owner: string;
  link?: string;
  /** Text can be read (a Google Doc; a docx / pdf / text file on OneDrive). */
  readable: boolean;
  text?: string;
}

export type ScanItem = MailItem | EventItem | DocItem;

export type SourceAvailability = Record<ProactiveSource, ProactiveProvider[]>;

// ── Availability ─────────────────────────────────────────────────────────────

const MS_TOOL_FOR: Record<ProactiveSource, string> = { mail: 'outlook_search_mail', calendar: 'outlook_list_events', documents: 'onedrive_search_files' };
const MS_FEATURE_FOR: Record<ProactiveSource, 'mail' | 'calendar' | 'files'> = { mail: 'mail', calendar: 'calendar', documents: 'files' };

interface GoogleProactiveAccountFilter {
  allSystem: boolean;
  excludedLabels: Set<string>;
  allowedLabels: string[] | null;
}

async function resolveGoogleProactiveAccountFilter(ownerId: string): Promise<GoogleProactiveAccountFilter> {
  const empty: GoogleProactiveAccountFilter = { allSystem: false, excludedLabels: new Set(), allowedLabels: null };
  if (platformSystemMailboxAddresses().size === 0) return empty;
  try {
    const prismaMod = await import('../../../../config/database');
    const db: any = prismaMod.default;
    if (typeof db?.googleOAuthToken?.findMany !== 'function') return empty;
    const rows = (await db.googleOAuthToken.findMany({
      where: { userId: ownerId },
      select: { email: true, label: true },
      orderBy: { createdAt: 'asc' },
    })) as Array<{ email?: string | null; label?: string | null }>;
    if (!Array.isArray(rows) || rows.length === 0) return empty;
    const excludedLabels = new Set<string>();
    const allowedLabels: string[] = [];
    for (const r of rows) {
      const label = String(r?.label || 'Personal').trim() || 'Personal';
      if (isPlatformSystemMailbox(r?.email)) {
        excludedLabels.add(label.toLowerCase());
      } else {
        allowedLabels.push(label);
      }
    }
    if (excludedLabels.size === 0) return empty;
    return { allSystem: allowedLabels.length === 0, excludedLabels, allowedLabels };
  } catch {
    return empty;
  }
}

async function isMicrosoftSystemMailbox(ownerId: string): Promise<boolean> {
  if (platformSystemMailboxAddresses().size === 0) return false;
  try {
    const { getMicrosoftConnection } = await import('../../microsoft/token-manager');
    const row = await getMicrosoftConnection(ownerId);
    return isPlatformSystemMailbox(row?.email);
  } catch {
    return false;
  }
}

/** Which providers each source can read for this owner and agent. Never throws (a failed probe = not available). */
export async function sourceAvailability(ownerId: string, agentToolGroups: unknown): Promise<SourceAvailability> {
  const out: SourceAvailability = { mail: [], calendar: [], documents: [] };
  const groups = normalizeAssistantToolGroups(agentToolGroups);
  const allows = (g: string) => groups === null || (groups as string[]).includes(g);
  const [google, microsoft] = await Promise.all([
    allows('connector_google')
      ? import('../../google/token-manager')
          .then(async (m) => {
            if (!(await m.hasGoogleConnected(ownerId))) return false;
            const filter = await resolveGoogleProactiveAccountFilter(ownerId);
            return !filter.allSystem;
          })
          .catch(() => false)
      : Promise.resolve(false),
    allows('connector_microsoft') ? microsoftFeatures(ownerId) : Promise.resolve(null),
  ]);
  for (const s of PROACTIVE_SOURCES) {
    if (google) out[s].push('google');
    if (microsoft?.has(MS_FEATURE_FOR[s])) out[s].push('microsoft');
  }
  return out;
}

async function microsoftFeatures(ownerId: string): Promise<Set<string> | null> {
  try {
    const [{ microsoftGraphConfigured }, { getMicrosoftConnection }, { microsoftFeatureView }] = await Promise.all([
      import('../../microsoft/microsoft-config'),
      import('../../microsoft/token-manager'),
      import('../../microsoft/microsoft-scopes'),
    ]);
    if (!microsoftGraphConfigured()) return null;
    const row = await getMicrosoftConnection(ownerId);
    if (!row || isPlatformSystemMailbox(row.email)) return null;
    return new Set(microsoftFeatureView(row.scopes ?? [], row.disabledFeatures ?? []).filter((f) => f.enabled).map((f) => f.id));
  } catch {
    return null;
  }
}

// ── Pure helpers ─────────────────────────────────────────────────────────────

const ONE_LINE = (s: unknown, max: number) => String(s ?? '').replace(/\s+/g, ' ').trim().slice(0, max);
const EMAIL_IN = /[A-Za-z0-9._%+'-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/g;

/** Every email address in a header value, lower-cased. Pure. */
export function addressesIn(value: unknown): string[] {
  return [...new Set((String(value ?? '').match(EMAIL_IN) ?? []).map((a) => a.toLowerCase()))];
}

function parseDate(s: unknown): Date | null {
  const t = Date.parse(String(s ?? '').trim());
  return Number.isNaN(t) ? null : new Date(t);
}

const hash = (s: string) => createHash('sha256').update(s).digest('hex').slice(0, 24);

/** A subject with its reply / forward prefixes removed, lower-cased. Pure. */
export function normalizedSubject(subject: unknown): string {
  let s = String(subject ?? '').trim();
  for (let i = 0; i < 5; i += 1) {
    const next = s.replace(/^(re|fw|fwd|tr|réf|aw)\s*:\s*/i, '');
    if (next === s) break;
    s = next;
  }
  return s.toLowerCase().replace(/\s+/g, ' ');
}

/** Gmail has no thread id in its listing: the conversation is (subject, the other participants). Pure. */
export function gmailThreadKey(subject: string, participants: string[]): string {
  return `t_${hash(`${normalizedSubject(subject)}|${[...new Set(participants.map((p) => p.toLowerCase()))].sort().join(',')}`)}`;
}

/** A Google event has no id in its listing: its key is (title, start). Pure. */
export function googleEventKey(title: string, startText: string): string {
  return `e_${hash(`${title.trim().toLowerCase()}|${startText.trim()}`)}`;
}

/**
 * Does a `--- Label (email) ---` divider match one of the caller's connected
 * Google accounts (`listGoogleAccountKeys`)? Accepts exact `label (email)` pair
 * or exact normalized label/email in the allow-list. Pure.
 */
function dividerMatchesAccount(rawLabel: string, accounts: readonly string[]): boolean {
  const keys = new Set(accounts.map((a) => a.trim().toLowerCase()).filter(Boolean));
  if (keys.size === 0) return false;
  const normalized = rawLabel.trim().toLowerCase();
  const pairMatch = /^(.*) \(([^()]+)\)\s*$/.exec(normalized);
  if (pairMatch) {
    const labelPart = pairMatch[1].trim();
    const emailPart = pairMatch[2].trim();
    return keys.has(`${labelPart} (${emailPart})`) || keys.has(emailPart) || keys.has(labelPart);
  }
  return keys.has(normalized);
}

/** Split a fan-out answer into its `--- Label (email) ---` account sections (one unlabelled section when single). Pure. */
function accountSections(text: string, accounts?: readonly string[]): Array<{ account: string | undefined; body: string }> {
  const parts = String(text ?? '').split(/^--- (.+?) ---$/m);
  if (parts.length === 1) return [{ account: undefined, body: parts[0] }];
  const out: Array<{ account: string | undefined; body: string }> = [];
  for (let i = 1; i < parts.length; i += 2) {
    const rawHeader = parts[i];
    if (accounts !== undefined && !dividerMatchesAccount(rawHeader, accounts)) continue;
    const label = rawHeader.replace(/\s*\([^)]*@[^)]*\)\s*$/, '').trim();
    out.push({ account: label || undefined, body: parts[i + 1] ?? '' });
  }
  if (out.length === 0) return [{ account: undefined, body: String(text ?? '') }];
  return out;
}

/**
 * Parse the google-mcp `gmail_list_messages` text (gmail.ts) into mail items
 * (refs assigned later). Pure.
 */
export function parseGmailList(
  text: string,
  folder: 'inbox' | 'sent',
  ownerAddresses: string[] = [],
  accounts?: readonly string[],
): Omit<MailItem, 'ref'>[] {
  const owners = new Set(ownerAddresses.map((a) => a.toLowerCase()));
  const out: Omit<MailItem, 'ref'>[] = [];
  for (const section of accountSections(text, accounts)) {
    const blocks = section.body.split(/\n(?=\d+\. )/);
    for (const block of blocks) {
      const head = /^\s*\d+\.\s+(🔵\s*)?\*\*(.*?)\*\*\s*$/m.exec(block);
      const id = /^\s*ID:\s*(\S+)/m.exec(block)?.[1];
      if (!head || !id) continue;
      const from = /^\s*From:\s*(.*)$/m.exec(block)?.[1] ?? '';
      const to = /^\s*To:\s*(.*)$/m.exec(block)?.[1] ?? '';
      const date = /^\s*Date:\s*(.*)$/m.exec(block)?.[1] ?? '';
      const preview = (/^\s*Preview:\s*([\s\S]*?)(?:\n\s*📎|$)/m.exec(block)?.[1] ?? '').replace(/…\s*$/, '');
      const fromAddress = addressesIn(from)[0] ?? null;
      const toAddresses = addressesIn(to);
      const subject = ONE_LINE(head[2], 300);
      const participants = [...(fromAddress ? [fromAddress] : []), ...toAddresses].filter((a) => !owners.has(a));
      out.push({
        type: 'mail', provider: 'google', source: 'gmail', messageId: id,
        threadKey: gmailThreadKey(subject, participants),
        folder, subject, from: ONE_LINE(from, 200), fromAddress, toAddresses, date: parseDate(date),
        snippet: ONE_LINE(preview, 300), unread: !!head[1], ...(section.account ? { account: section.account } : {}),
      });
    }
  }
  return out;
}

/** Parse the google-mcp `calendar_list_events` text (calendar.ts, displayTimezone UTC). Pure. */
export function parseGoogleEvents(text: string): Omit<EventItem, 'ref'>[] {
  const out: Omit<EventItem, 'ref'>[] = [];
  for (const section of accountSections(text)) {
    for (const block of section.body.split(/\n(?=📅 )/)) {
      const head = /^\s*📅\s+\*\*(.*?)\*\*\s*$/m.exec(block);
      if (!head) continue;
      const startText = (/^\s*Start:\s*(.*)$/m.exec(block)?.[1] ?? '').trim();
      const title = ONE_LINE(head[1], 300);
      out.push({
        type: 'event', provider: 'google', source: 'google_calendar',
        eventId: googleEventKey(title, startText), title, start: parseDate(startText), startText: ONE_LINE(startText, 80),
        end: ONE_LINE(/^\s*End:\s*(.*)$/m.exec(block)?.[1], 80),
        attendees: ONE_LINE(/^\s*Attendees:\s*(.*)$/m.exec(block)?.[1], 400).split(/,\s*/).filter(Boolean).slice(0, 10),
        organizer: ONE_LINE(/^\s*Organizer:\s*(.*)$/m.exec(block)?.[1], 200),
        location: ONE_LINE(/^\s*📍\s*(.*)$/m.exec(block)?.[1], 200),
        note: ONE_LINE(/^\s*Note:\s*(.*)$/m.exec(block)?.[1], 200),
      });
    }
  }
  return out;
}

/** Parse the google-mcp `drive_list_files` text (drive.ts). Pure. */
export function parseDriveList(text: string): Omit<DocItem, 'ref'>[] {
  const out: Omit<DocItem, 'ref'>[] = [];
  for (const section of accountSections(text)) {
    for (const block of section.body.split(/\n\n+/)) {
      const head = /^\s*(\S+\s+[A-Za-z]+)\s+\*\*(.*?)\*\*\s*$/m.exec(block);
      const id = /^\s*ID:\s*(\S+)/m.exec(block)?.[1];
      if (!head || !id) continue;
      const kind = head[1].replace(/^\S+\s+/, '');
      out.push({
        type: 'doc', provider: 'google', source: 'google_drive', fileId: id, name: ONE_LINE(head[2], 300), kind,
        modified: parseDate(/^\s*Modified:\s*(.*)$/m.exec(block)?.[1]),
        owner: ONE_LINE(/^\s*Owner:\s*(.*)$/m.exec(block)?.[1], 120),
        ...(/^\s*Link:\s*(\S+)/m.exec(block)?.[1] ? { link: /^\s*Link:\s*(\S+)/m.exec(block)![1] } : {}),
        readable: kind === 'Doc',
      });
    }
  }
  return out;
}

/** A Graph message → a mail item. Pure. */
export function graphMessageToItem(m: any, folder: 'inbox' | 'sent'): Omit<MailItem, 'ref'> | null {
  if (!m || typeof m.id !== 'string') return null;
  const fromAddress = typeof m.from?.emailAddress?.address === 'string' ? m.from.emailAddress.address.toLowerCase() : null;
  const name = m.from?.emailAddress?.name;
  const toAddresses = (Array.isArray(m.toRecipients) ? m.toRecipients : [])
    .map((r: any) => String(r?.emailAddress?.address ?? '').toLowerCase()).filter((a: string) => a.includes('@'));
  return {
    type: 'mail', provider: 'microsoft', source: 'outlook', messageId: m.id,
    threadKey: typeof m.conversationId === 'string' && m.conversationId ? `c_${hash(m.conversationId)}` : gmailThreadKey(String(m.subject ?? ''), [...(fromAddress ? [fromAddress] : []), ...toAddresses]),
    folder, subject: ONE_LINE(m.subject || '(no subject)', 300),
    from: fromAddress ? ONE_LINE(name && name !== fromAddress ? `${name} <${fromAddress}>` : fromAddress, 200) : '',
    fromAddress, toAddresses, date: parseDate(m.receivedDateTime ?? m.sentDateTime),
    snippet: ONE_LINE(m.bodyPreview, 300), unread: m.isRead === false,
    ...(typeof m.webLink === 'string' ? { link: m.webLink } : {}),
  };
}

/** A Graph event → an event item. Pure. */
export function graphEventToItem(e: any): Omit<EventItem, 'ref'> | null {
  if (!e || typeof e.id !== 'string' || e.isCancelled === true) return null;
  const startRaw = String(e.start?.dateTime ?? '');
  const start = parseDate(startRaw && !/Z$|[+-]\d\d:?\d\d$/.test(startRaw) ? `${startRaw}Z` : startRaw);
  const person = (x: any) => ONE_LINE(x?.emailAddress?.name || x?.emailAddress?.address, 120);
  return {
    type: 'event', provider: 'microsoft', source: 'outlook_calendar', eventId: e.id, title: ONE_LINE(e.subject || '(no title)', 300),
    start, startText: start ? start.toISOString() : ONE_LINE(startRaw, 80), end: ONE_LINE(e.end?.dateTime, 80),
    attendees: (Array.isArray(e.attendees) ? e.attendees : []).map(person).filter(Boolean).slice(0, 10),
    organizer: person(e.organizer), location: ONE_LINE(e.location?.displayName, 200), note: ONE_LINE(e.bodyPreview, 200),
    ...(typeof e.webLink === 'string' ? { link: e.webLink } : {}),
  };
}

const MS_READABLE = /\.(docx|pdf|txt|md|pptx|xlsx)$/i;

/** A Graph driveItem → a document item. Pure. */
export function graphDriveItemToItem(it: any): Omit<DocItem, 'ref'> | null {
  if (!it || typeof it.id !== 'string' || it.folder) return null;
  const name = ONE_LINE(it.name, 300);
  return {
    type: 'doc', provider: 'microsoft', source: 'onedrive', fileId: it.id, name, kind: ONE_LINE(it.file?.mimeType || 'file', 80),
    modified: parseDate(it.lastModifiedDateTime), owner: ONE_LINE(it.lastModifiedBy?.user?.displayName ?? it.createdBy?.user?.displayName, 120),
    ...(typeof it.webUrl === 'string' ? { link: it.webUrl } : {}),
    readable: MS_READABLE.test(name),
  };
}

// ── The readers (injectable) ─────────────────────────────────────────────────

export interface ReadWindow {
  /** Received mail on or after. */
  inboxSince: Date;
  sentSince: Date;
  eventsFrom: Date;
  eventsTo: Date;
  docsSince: Date;
  /** The owner's own addresses (so "the other participants" can be told apart). */
  ownerAddresses: string[];
}

export interface ScanReaders {
  mail(ownerId: string, provider: ProactiveProvider, folder: 'inbox' | 'sent', w: ReadWindow, max: number): Promise<Omit<MailItem, 'ref'>[]>;
  mailBody(ownerId: string, item: MailItem): Promise<string>;
  events(ownerId: string, provider: ProactiveProvider, w: ReadWindow, max: number): Promise<Omit<EventItem, 'ref'>[]>;
  docs(ownerId: string, provider: ProactiveProvider, w: ReadWindow, max: number): Promise<Omit<DocItem, 'ref'>[]>;
  docText(ownerId: string, item: DocItem): Promise<string>;
}

class ReadFailed extends Error {
  constructor(message: string, readonly accounts: readonly string[] = []) {
    super(message);
  }
}

/** A connector answer that is a one-line failure, not a listing. */
function looksLikeFailure(text: string): boolean {
  const t = text.trim();
  return !!t && !/\bID:\s|📅|Found \d+ |Showing \d|No messages|No files|No events/i.test(t);
}

async function msToken(ownerId: string, source: ProactiveSource): Promise<string> {
  const { resolveMicrosoftForTool } = await import('../../microsoft/microsoft-graph');
  const r = await resolveMicrosoftForTool(ownerId, MS_TOOL_FOR[source]);
  if (!r.ok) throw new ReadFailed(r.reason);
  return r.token;
}

/**
 * A bounded, single-line excerpt of the connector answer that tripped
 * `looksLikeFailure` — carried on the ReadFailed message so the guard's
 * `proactive: read failed (...): gmail list: <detail>` warn NAMES the cause
 * instead of discarding it (tickets e68d9710 / 146026d6: repeated passes
 * logged only "gmail list" and the emitting text was unrecoverable).
 * The "gmail list" prefix is kept verbatim — the log-signal fingerprint and
 * the acceptance messagePattern match on it as a substring.
 */
export function gmailFailureDetail(text: string, max = 200): string {
  const flat = String(text ?? '').replace(/\s+/g, ' ').trim();
  if (!flat) return '(empty answer)';
  return flat.length > max ? `${flat.slice(0, max)}…` : flat;
}

/**
 * The failing accounts' section labels from a multi-account Google fan-out
 * answer (google-mcp failureSections: `[accounts <hex>]` then
 * `--- Label (email) ---` per failed account; one account → no header, no
 * token). Used ONLY as latch-key tokens for the auth read-warn latch
 * (proactive-read-warn.ts) — never rendered into a log line. Bounded, deduped,
 * line-anchored so an error body quoting a divider is not mistaken for one.
 */
export function gmailFailureAccounts(text: string, max = 20): string[] {
  const out: string[] = [];
  const seen = new Set<string>();
  for (const m of String(text ?? '').matchAll(/^---\s+(.+?)\s+---\s*$/gm)) {
    const acct = m[1].trim().slice(0, 120);
    if (!acct || seen.has(acct)) continue;
    seen.add(acct);
    out.push(acct);
    if (out.length >= max) break;
  }
  return out;
}

const epoch = (d: Date) => Math.floor(d.getTime() / 1000);

/** The production readers: the Google MCP connector and Microsoft Graph. */
export const defaultScanReaders: ScanReaders = {
  async mail(ownerId, provider, folder, w, max) {
    if (provider === 'google') {
      const acctFilter = await resolveGoogleProactiveAccountFilter(ownerId);
      if (acctFilter.allSystem) return [];
      const { getGmailMessages } = await import('../../google/google-mcp');
      const since = folder === 'inbox' ? w.inboxSince : w.sentSince;
      const query = `in:${folder} after:${epoch(since)}`;
      if (acctFilter.allowedLabels !== null) {
        const items: Omit<MailItem, 'ref'>[] = [];
        let failures = 0;
        const failed: string[] = [];
        const failedAccounts: string[] = [];
        for (const lbl of acctFilter.allowedLabels) {
          const text = await getGmailMessages(ownerId, query, max, undefined, lbl);
          const parsed = parseGmailList(text, folder, w.ownerAddresses).map((it) => (it.account ? it : { ...it, account: lbl }));
          if (!parsed.length && looksLikeFailure(text)) {
            failures += 1;
            failed.push(`${lbl}: ${gmailFailureDetail(text)}`);
            failedAccounts.push(lbl);
          } else {
            items.push(...parsed);
          }
        }
        if (!items.length && failures > 0) throw new ReadFailed(`gmail list: ${failed.join(' | ')}`, failedAccounts);
        return items.slice(0, max);
      }
      const text = await getGmailMessages(ownerId, query, max);
      const items = parseGmailList(text, folder, w.ownerAddresses);
      if (!items.length && looksLikeFailure(text)) throw new ReadFailed(`gmail list: ${gmailFailureDetail(text)}`, gmailFailureAccounts(text));
      return items.slice(0, max);
    }
    if (await isMicrosoftSystemMailbox(ownerId)) return [];
    const token = await msToken(ownerId, 'mail');
    const { graphPaged } = await import('../../microsoft/graph-client');
    const inbox = folder === 'inbox';
    const field = inbox ? 'receivedDateTime' : 'sentDateTime';
    const page = await graphPaged<any>(token, `/me/mailFolders/${inbox ? 'inbox' : 'sentitems'}/messages`, {
      operation: 'proactive mail list',
      query: {
        $select: `id,subject,from,toRecipients,${field},bodyPreview,isRead,webLink,conversationId`,
        $filter: `${field} ge ${(inbox ? w.inboxSince : w.sentSince).toISOString()}`,
        $orderby: `${field} desc`,
        $top: max,
      },
      maxItems: max,
      maxPages: 1,
    });
    return page.items.map((m) => graphMessageToItem(m, folder)).filter((x): x is Omit<MailItem, 'ref'> => !!x);
  },

  async mailBody(ownerId, item) {
    if (item.provider === 'google') {
      const acctFilter = await resolveGoogleProactiveAccountFilter(ownerId);
      if (acctFilter.allSystem || (item.account && acctFilter.excludedLabels.has(item.account.toLowerCase()))) return '';
      const { getGmailMessage } = await import('../../google/google-mcp');
      const text = await getGmailMessage(ownerId, item.messageId, item.account);
      return text.replace(/^\[Gmail Message\]\n?/, '');
    }
    if (await isMicrosoftSystemMailbox(ownerId)) return '';
    const token = await msToken(ownerId, 'mail');
    const { graphRequest } = await import('../../microsoft/graph-client');
    const m: any = await graphRequest(token, `/me/messages/${encodeURIComponent(item.messageId)}`, {
      operation: 'proactive mail read', query: { $select: 'body' }, headers: { Prefer: 'outlook.body-content-type="text"' },
    });
    return String(m?.body?.content ?? '');
  },

  async events(ownerId, provider, w, max) {
    if (provider === 'google') {
      const acctFilter = await resolveGoogleProactiveAccountFilter(ownerId);
      if (acctFilter.allSystem) return [];
      const { getCalendarEvents } = await import('../../google/google-mcp');
      const text = await getCalendarEvents(ownerId, w.eventsFrom.toISOString(), w.eventsTo.toISOString(), max, 'UTC');
      const filteredText = acctFilter.excludedLabels.size > 0
        ? accountSections(text)
            .filter((s) => !s.account || !acctFilter.excludedLabels.has(s.account.toLowerCase()))
            .map((s) => (s.account ? `--- ${s.account} ---\n${s.body}` : s.body))
            .join('\n')
        : text;
      const items = parseGoogleEvents(filteredText);
      if (!items.length && looksLikeFailure(filteredText)) throw new ReadFailed('calendar list');
      return items.slice(0, max);
    }
    if (await isMicrosoftSystemMailbox(ownerId)) return [];
    const token = await msToken(ownerId, 'calendar');
    const { graphPaged } = await import('../../microsoft/graph-client');
    const page = await graphPaged<any>(token, '/me/calendarView', {
      operation: 'proactive calendar list',
      query: {
        startDateTime: w.eventsFrom.toISOString(), endDateTime: w.eventsTo.toISOString(),
        $select: 'id,subject,start,end,location,organizer,attendees,isCancelled,webLink,bodyPreview', $orderby: 'start/dateTime', $top: max,
      },
      headers: { Prefer: 'outlook.timezone="UTC"' },
      maxItems: max,
      maxPages: 1,
    });
    return page.items.map(graphEventToItem).filter((x): x is Omit<EventItem, 'ref'> => !!x);
  },

  async docs(ownerId, provider, w, max) {
    if (provider === 'google') {
      const acctFilter = await resolveGoogleProactiveAccountFilter(ownerId);
      if (acctFilter.allSystem) return [];
      const { listDriveFiles } = await import('../../google/google-mcp');
      if (acctFilter.allowedLabels !== null) {
        const items: Omit<DocItem, 'ref'>[] = [];
        let failures = 0;
        for (const lbl of acctFilter.allowedLabels) {
          const text = await listDriveFiles(ownerId, '', lbl);
          const parsed = parseDriveList(text).filter((d) => !d.modified || d.modified.getTime() >= w.docsSince.getTime() - 86_400_000);
          if (!parsed.length && looksLikeFailure(text)) failures += 1;
          else items.push(...parsed);
        }
        if (!items.length && failures > 0) throw new ReadFailed('drive list');
        return items.slice(0, max);
      }
      const text = await listDriveFiles(ownerId, '');
      const items = parseDriveList(text).filter((d) => !d.modified || d.modified.getTime() >= w.docsSince.getTime() - 86_400_000);
      if (!items.length && looksLikeFailure(text)) throw new ReadFailed('drive list');
      return items.slice(0, max);
    }
    if (await isMicrosoftSystemMailbox(ownerId)) return [];
    const token = await msToken(ownerId, 'documents');
    const { graphPaged } = await import('../../microsoft/graph-client');
    const page = await graphPaged<any>(token, '/me/drive/recent', {
      operation: 'proactive files list',
      query: { $top: max },
      maxItems: max,
      maxPages: 1,
    });
    return page.items.map(graphDriveItemToItem)
      .filter((x): x is Omit<DocItem, 'ref'> => !!x && (!x.modified || x.modified.getTime() >= w.docsSince.getTime()));
  },

  async docText(ownerId, item) {
    if (item.provider === 'google') {
      const { getDocContent } = await import('../../google/google-mcp');
      return (await getDocContent(ownerId, item.fileId)).replace(/^\[Google Doc Content\]\n?/, '');
    }
    const { readOneDriveFile } = await import('../../microsoft/microsoft-graph');
    return readOneDriveFile(ownerId, { itemId: item.fileId });
  },
};

// ── Gathering one pass's items ───────────────────────────────────────────────

export interface GatherPlan {
  /** Per source, the providers to read (enabled ∩ available). */
  providers: SourceAvailability;
  window: ReadWindow;
}

export interface GatherResult {
  items: ScanItem[];
  read: { mail: number; events: number; docs: number; bodies: number };
  /** "<provider>:<operation>" for each read that failed (no content). */
  errors: string[];
}

const sortNewest = <T extends { date?: Date | null; modified?: Date | null }>(a: T, b: T) =>
  ((b.date ?? b.modified)?.getTime() ?? 0) - ((a.date ?? a.modified)?.getTime() ?? 0);

/**
 * Read one pass's items under the bounds, assign the refs the model will cite
 * (M1…, E1…, D1…), then read the few bodies / document texts allowed.
 * A failed read is skipped (recorded in `errors`), never fatal.
 */
export async function gatherScanItems(ownerId: string, plan: GatherPlan, readers: ScanReaders = defaultScanReaders): Promise<GatherResult> {
  const L = PROACTIVE_LIMITS;
  const errors: string[] = [];
  const guard = async <T>(label: string, fn: () => Promise<T[]>): Promise<T[]> => {
    try {
      return await fn();
    } catch (err: any) {
      errors.push(label);
      const detail = err instanceof ReadFailed ? err.message : (err?.name ?? 'error');
      const line = `proactive: read failed (${label}): ${detail}`;
      // Tickets e68d9710 / 146026d6: a Google AUTH-class read failure is an
      // external dependency state (standing OAuth rejection): emit it TAGGED
      // external (object form — never logger.warn(line, meta)) and latched to
      // <= 1 row / 24 h / account. The line text is byte-identical to the
      // pre-fix warn so the sweep fingerprint and messagePattern keep matching.
      if (err instanceof ReadFailed && isGoogleAuthReadFailure(label, detail)) {
        await warnProactiveAuthReadOnce(label, err.accounts ?? [], line);
      } else {
        logger.warn(line);
      }
      return [];
    }
  };

  const mailRaw: Omit<MailItem, 'ref'>[] = [];
  const eventRaw: Omit<EventItem, 'ref'>[] = [];
  const docRaw: Omit<DocItem, 'ref'>[] = [];
  const reads: Promise<void>[] = [];
  for (const p of plan.providers.mail) {
    reads.push(guard(`${p}:mail_inbox`, () => readers.mail(ownerId, p, 'inbox', plan.window, L.inboxMax)).then((x) => { mailRaw.push(...x.slice(0, L.inboxMax)); }));
    reads.push(guard(`${p}:mail_sent`, () => readers.mail(ownerId, p, 'sent', plan.window, L.sentMax)).then((x) => { mailRaw.push(...x.slice(0, L.sentMax)); }));
  }
  for (const p of plan.providers.calendar) reads.push(guard(`${p}:events`, () => readers.events(ownerId, p, plan.window, L.eventsMax)).then((x) => { eventRaw.push(...x.slice(0, L.eventsMax)); }));
  for (const p of plan.providers.documents) reads.push(guard(`${p}:docs`, () => readers.docs(ownerId, p, plan.window, L.docsMax)).then((x) => { docRaw.push(...x.slice(0, L.docsMax)); }));
  await Promise.all(reads);

  // Window + dedupe (a message can surface in two folders / accounts), newest first, capped overall.
  const seenMail = new Set<string>();
  const mail = mailRaw
    .filter((m) => !m.date || m.date.getTime() >= (m.folder === 'inbox' ? plan.window.inboxSince : plan.window.sentSince).getTime())
    .sort(sortNewest)
    .filter((m) => { const k = `${m.source}:${m.messageId}`; if (seenMail.has(k)) return false; seenMail.add(k); return true; })
    .slice(0, L.inboxMax + L.sentMax)
    .map((m, i): MailItem => ({ ...m, ref: `M${i + 1}` }));
  const events = eventRaw
    .filter((e) => !e.start || (e.start.getTime() >= plan.window.eventsFrom.getTime() - 3_600_000 && e.start.getTime() <= plan.window.eventsTo.getTime()))
    .sort((a, b) => (a.start?.getTime() ?? Infinity) - (b.start?.getTime() ?? Infinity))
    .slice(0, L.eventsMax)
    .map((e, i): EventItem => ({ ...e, ref: `E${i + 1}` }));
  const docs = docRaw.sort(sortNewest).slice(0, L.docsMax).map((d, i): DocItem => ({ ...d, ref: `D${i + 1}` }));

  // Bodies: received mail first (unread before read, newest first), then document texts.
  let bodies = 0;
  const bodyCandidates = mail.filter((m) => m.folder === 'inbox').sort((a, b) => Number(b.unread) - Number(a.unread)).slice(0, L.mailBodiesMax);
  await Promise.all(bodyCandidates.map(async (m) => {
    const [text] = await guard(`${m.provider}:mail_body`, async () => [await readers.mailBody(ownerId, m)]);
    if (typeof text === 'string' && text.trim()) { m.body = text.slice(0, L.mailBodyChars); bodies += 1; }
  }));
  await Promise.all(docs.filter((d) => d.readable).slice(0, L.docBodiesMax).map(async (d) => {
    const [text] = await guard(`${d.provider}:doc_text`, async () => [await readers.docText(ownerId, d)]);
    if (typeof text === 'string' && text.trim()) { d.text = text.slice(0, L.docBodyChars); bodies += 1; }
  }));

  return { items: [...mail, ...events, ...docs], read: { mail: mail.length, events: events.length, docs: docs.length, bodies }, errors };
}

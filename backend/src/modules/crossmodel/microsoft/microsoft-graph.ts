/**
 * Microsoft 365 tools (AGT-3) — Outlook mail + calendar, Teams, OneDrive and
 * SharePoint over Microsoft Graph v1.0 (graph-client.ts).
 *
 * Every tool resolves the caller's connection FIRST (resolveMicrosoftForTool):
 * instance configured → feature allowed by the admin (MS_GRAPH_FEATURES) →
 * connected + live token → feature not switched off by the user → the granted
 * scopes cover the tool. Each refusal is its own actionable line, so the model
 * can tell the user exactly what to do instead of "no result".
 *
 * READS answer formatted text (ids included — they are the handles the
 * follow-up tools take). A failed Graph call answers ONE readable line
 * (graphErrorText). Platform-side outcomes (Graph unreachable / 5xx) and
 * successes are recorded on the shared read-path health row
 * (integration-health.ts, provider 'microsoft'); the user's own 4xx answers are
 * not — they say nothing about Graph's health.
 *
 * WRITES answer {ok, text, ids, reason?}; coding-integrations.ts wraps them in
 * the JSON envelope the action verifier reads, and gates them first (human
 * turn for sends and posts, SUP-1 approval rules). This module never decides
 * WHETHER a write may run — only how to run it.
 *
 * File text goes through the CHAT-8 extractors (text-extract.ts) — docx, xlsx,
 * pptx, pdf, plain text — loaded lazily (pdf-extract pulls the model seat graph).
 */

import logger from '../../../utils/logger';
import { getValidMicrosoftToken, type MicrosoftTokenRow } from './token-manager';
import { microsoftGraphConfigured } from './microsoft-config';
import {
  MICROSOFT_TOOL_SPECS, MICROSOFT_FEATURE_LABELS, adminMicrosoftFeatures, extraMicrosoftScopes,
  missingMicrosoftScopesForTool, normalizeMicrosoftScope,
} from './microsoft-scopes';
import { GraphApiError, graphDownload, graphErrorText, graphPaged, graphRequest, type GraphRequestInit } from './graph-client';

// ── helpers ──────────────────────────────────────────────────────────────────

const S = (v: unknown): string => (v == null ? '' : String(v));
const clampInt = (v: unknown, def: number, min: number, max: number): number => {
  const n = Number(v);
  if (!Number.isFinite(n)) return def;
  return Math.max(min, Math.min(max, Math.floor(n)));
};
const seg = (v: unknown): string => encodeURIComponent(S(v).trim());
const BODY_MAX = 20_000;
const FILE_TEXT_MAX = 60_000;
const FILE_BYTES_MAX = 15 * 1024 * 1024;
const UPLOAD_BYTES_MAX = 4 * 1024 * 1024;
const MAIL_FOLDERS = new Set(['inbox', 'sentitems', 'drafts', 'archive', 'deleteditems', 'junkemail']);
const EMAIL_RE = /^[^\s@<>(),;:"]+@[^\s@<>(),;:"]+\.[^\s@<>(),;:"]+$/;

/** Minimal HTML → text for Teams message bodies (tags dropped, common entities decoded). */
export function htmlToPlain(html: string): string {
  return S(html)
    .replace(/<br\s*\/?>/gi, '\n')
    .replace(/<\/(p|div|li|tr|h[1-6])>/gi, '\n')
    .replace(/<[^>]+>/g, '')
    .replace(/&nbsp;/g, ' ')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&#39;|&apos;/g, "'")
    .replace(/&amp;/g, '&')
    .replace(/[ \t]+\n/g, '\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

function clip(text: string, max: number): string {
  const t = S(text);
  return t.length > max ? `${t.slice(0, max)}\n…[truncated ${t.length - max} chars]` : t;
}

function addr(r: any): string {
  const e = r?.emailAddress;
  if (!e) return '';
  return e.name && e.address && e.name !== e.address ? `${e.name} <${e.address}>` : S(e.address || e.name);
}

function when(dt: any): string {
  if (!dt) return '';
  if (typeof dt === 'string') return dt.replace(/\.\d+(?=Z?$)/, '');
  return `${S(dt.dateTime).replace(/\.\d+$/, '')}${dt.timeZone ? ` ${dt.timeZone}` : ''}`;
}

function kb(bytes: unknown): string {
  const n = Number(bytes);
  if (!Number.isFinite(n)) return '?';
  return n >= 1024 * 1024 ? `${(n / 1024 / 1024).toFixed(1)} MB` : `${Math.max(1, Math.round(n / 1024))} KB`;
}

function recipients(list: unknown): Array<{ emailAddress: { address: string } }> | { error: string } {
  const raw = Array.isArray(list) ? list.map(S) : S(list).split(/[,;]/);
  const out: Array<{ emailAddress: { address: string } }> = [];
  for (const r of raw) {
    const a = r.trim().replace(/^.*<([^>]+)>\s*$/, '$1').trim();
    if (!a) continue;
    if (!EMAIL_RE.test(a)) return { error: `"${a}" is not an email address` };
    out.push({ emailAddress: { address: a } });
  }
  if (out.length > 50) return { error: 'at most 50 recipients per field' };
  return out;
}

async function recordHealth(ok: boolean, err?: unknown): Promise<void> {
  // Only Graph's own health: a success, or a platform-side failure.
  if (!ok && !(err instanceof GraphApiError && err.platformSide)) return;
  try {
    const { recordReadOutcome } = await import('../integration-health');
    await recordReadOutcome('microsoft', ok, ok ? undefined : graphErrorText(err));
  } catch { /* health recording never breaks a read */ }
}

// ── account resolution ──────────────────────────────────────────────────────

export type MicrosoftToolResolution =
  | { ok: true; token: string; row: MicrosoftTokenRow; account: string }
  | { ok: false; reason: 'not_configured' | 'feature_off_admin' | 'not_connected' | 'refresh_failed' | 'feature_off_user' | 'missing_scopes' | 'unknown_tool'; message: string };

export async function resolveMicrosoftForTool(userId: string, tool: string): Promise<MicrosoftToolResolution> {
  const spec = MICROSOFT_TOOL_SPECS[tool];
  if (!spec) return { ok: false, reason: 'unknown_tool', message: `Unknown Microsoft 365 tool: ${tool}` };
  if (!microsoftGraphConfigured()) {
    return { ok: false, reason: 'not_configured', message: 'Microsoft 365 is not set up on this Digby instance (an admin registers an Entra ID app and sets MS_GRAPH_CLIENT_ID) — reconnecting will not help.' };
  }
  const label = MICROSOFT_FEATURE_LABELS[spec.feature];
  if (!adminMicrosoftFeatures().includes(spec.feature)) {
    return { ok: false, reason: 'feature_off_admin', message: `${label} is turned off on this Digby instance by its administrator (MS_GRAPH_FEATURES) — the user cannot turn it on; say so.` };
  }
  const tok = await getValidMicrosoftToken(userId);
  if (!tok.ok) return { ok: false, reason: tok.reason, message: tok.message };
  if ((tok.row.disabledFeatures ?? []).includes(spec.feature)) {
    return { ok: false, reason: 'feature_off_user', message: `The user switched ${label} off for their Microsoft 365 connection (Account → Integrations → Microsoft 365). Do not retry; tell them they can switch it back on there.` };
  }
  const missing = missingMicrosoftScopesForTool(tool, tok.row.scopes);
  if (missing.length) {
    const needsAdminScope = missing.some((s) => normalizeMicrosoftScope(s) === 'channelmessage.read.all');
    if (needsAdminScope && !extraMicrosoftScopes().length) {
      return { ok: false, reason: 'missing_scopes', message: 'Reading Teams CHANNEL messages needs the ChannelMessage.Read.All permission, which always needs tenant-admin consent and is not enabled on this Digby instance (an admin consents in Entra ID and adds it to MS_GRAPH_EXTRA_SCOPES). Chat messages (teams_list_chats / teams_chat_messages) work without it. Say so; do not retry.' };
    }
    return { ok: false, reason: 'missing_scopes', message: `The Microsoft 365 connection was not granted ${missing.join(', ')}, which ${tool} needs. The user turns ${label} on in Account → Integrations → Microsoft 365 (a quick re-consent; a work account may need its admin's approval). You cannot grant it yourself — say so; do not retry.` };
  }
  const account = tok.row.email ? `${tok.row.displayName ? `${tok.row.displayName} ` : ''}<${tok.row.email}>`.trim() : 'Microsoft 365';
  return { ok: true, token: tok.token, row: tok.row, account };
}

/** Per-call Graph options: `quick` (context prefetch) keeps every leg short and barely retried. */
function opts(operation: string, quick?: boolean, extra: Partial<GraphRequestInit> = {}): GraphRequestInit {
  return { operation, ...(quick ? { timeoutMs: 8_000, maxRetries: 1 } : {}), ...extra };
}

export interface ReadOptions { quick?: boolean }

/** Run a read: resolve, call, format; every failure becomes one line. */
async function runRead(userId: string, tool: string, fn: (token: string, account: string) => Promise<string>): Promise<string> {
  const acct = await resolveMicrosoftForTool(userId, tool);
  if (!acct.ok) return acct.message;
  try {
    const out = await fn(acct.token, acct.account);
    void recordHealth(true);
    return out;
  } catch (err) {
    void recordHealth(false, err);
    if (!(err instanceof GraphApiError)) logger.warn(`Microsoft ${tool} failed: ${(err as any)?.message || err}`);
    return graphErrorText(err, tool.replace(/_/g, ' '));
  }
}

// ── Outlook mail ─────────────────────────────────────────────────────────────

const MAIL_SELECT = 'id,subject,from,receivedDateTime,bodyPreview,hasAttachments,isRead,webLink';

export async function searchMail(userId: string, args: any, o: ReadOptions = {}): Promise<string> {
  return runRead(userId, 'outlook_search_mail', async (token, account) => {
    const limit = clampInt(args?.limit, 15, 1, 50);
    const folder = S(args?.folder).trim().toLowerCase();
    if (folder && !MAIL_FOLDERS.has(folder)) return `outlook_search_mail: folder must be one of ${[...MAIL_FOLDERS].join(', ')}.`;
    const q = S(args?.query).replace(/"/g, '').trim();
    const unreadOnly = args?.unreadOnly === true;
    const path = folder ? `/me/mailFolders/${folder}/messages` : '/me/messages';
    const query: Record<string, string | number> = { $select: MAIL_SELECT, $top: Math.min(limit, 25) };
    if (q) query.$search = `"${q}"`; // $search cannot be combined with $orderby / $filter on messages
    else {
      query.$orderby = 'receivedDateTime desc';
      if (unreadOnly) query.$filter = 'isRead eq false';
    }
    const page = await graphPaged<any>(token, path, { ...opts('mail search', o.quick), query, maxItems: limit, maxPages: 3 });
    let items = page.items;
    if (q && unreadOnly) items = items.filter((m) => m.isRead === false);
    const head = `[Outlook Mail — ${account} — ${items.length} message(s)${q ? ` for "${q}"` : ''}${folder ? ` in ${folder}` : ''}${page.truncated ? '; MORE exist beyond this page (narrow the query or raise limit, max 50) — not a complete list' : ''}]`;
    if (!items.length) return `${head}\nNo messages matched.`;
    const lines = items.map((m, i) => [
      `${i + 1}. ${S(m.subject) || '(no subject)'}`,
      `   id: ${m.id}`,
      `   from: ${addr(m.from) || 'unknown'} · ${when(m.receivedDateTime)}${m.isRead === false ? ' · unread' : ''}${m.hasAttachments ? ' · has attachments' : ''}`,
      m.bodyPreview ? `   ${S(m.bodyPreview).replace(/\s+/g, ' ').slice(0, 200)}` : '',
    ].filter(Boolean).join('\n'));
    return `${head}\n${lines.join('\n')}`;
  });
}

export async function readMail(userId: string, args: any): Promise<string> {
  return runRead(userId, 'outlook_read_mail', async (token, account) => {
    const id = S(args?.messageId).trim();
    if (!id) return 'outlook_read_mail needs messageId (from outlook_search_mail).';
    const m: any = await graphRequest(token, `/me/messages/${seg(id)}`, {
      operation: 'mail read',
      query: {
        $select: 'id,subject,from,toRecipients,ccRecipients,receivedDateTime,body,hasAttachments,webLink,conversationId',
        $expand: 'attachments($select=id,name,contentType,size,isInline)',
      },
      headers: { Prefer: 'outlook.body-content-type="text"' },
    });
    const atts: any[] = Array.isArray(m?.attachments) ? m.attachments : [];
    const body = m?.body?.contentType === 'html' ? htmlToPlain(m.body.content) : S(m?.body?.content);
    return [
      `[Outlook Message — ${account}]`,
      `Subject: ${S(m?.subject) || '(no subject)'}`,
      `From: ${addr(m?.from)}`,
      `To: ${(m?.toRecipients ?? []).map(addr).join(', ')}`,
      ...(m?.ccRecipients?.length ? [`Cc: ${m.ccRecipients.map(addr).join(', ')}`] : []),
      `Date: ${when(m?.receivedDateTime)}`,
      `id: ${m?.id ?? id}`,
      ...(m?.webLink ? [`Link: ${m.webLink}`] : []),
      atts.length
        ? `Attachments (${atts.length}):\n${atts.map((a) => `- ${S(a.name)} (${S(a.contentType) || 'unknown type'}, ${kb(a.size)}${a.isInline ? ', inline' : ''}) id: ${a.id}`).join('\n')}`
        : 'Attachments: none',
      '',
      clip(body, BODY_MAX),
    ].join('\n');
  });
}

// ── Outlook calendar ─────────────────────────────────────────────────────────

const EVENT_SELECT = 'id,subject,start,end,location,organizer,isAllDay,webLink,onlineMeeting,isCancelled';

function eventLine(e: any, i: number): string {
  const loc = S(e?.location?.displayName);
  const join = S(e?.onlineMeeting?.joinUrl);
  return [
    `${i + 1}. ${S(e.subject) || '(no title)'}${e.isCancelled ? ' [cancelled]' : ''}`,
    `   ${e.isAllDay ? `all day ${S(e.start?.dateTime).slice(0, 10)}` : `${when(e.start)} → ${when(e.end)}`}${loc ? ` · ${loc}` : ''}`,
    `   organizer: ${addr(e.organizer) || 'unknown'} · id: ${e.id}${join ? ` · join: ${join}` : ''}`,
  ].join('\n');
}

export async function listEvents(userId: string, args: any, o: ReadOptions = {}): Promise<string> {
  return runRead(userId, 'outlook_list_events', async (token, account) => {
    const nowMs = Date.now();
    const start = S(args?.startDateTime).trim() || new Date(nowMs).toISOString();
    if (Number.isNaN(Date.parse(start))) return 'outlook_list_events: startDateTime must be ISO 8601.';
    const days = clampInt(args?.daysAhead, 7, 1, 62);
    const end = S(args?.endDateTime).trim() || new Date(Date.parse(start) + days * 86_400_000).toISOString();
    if (Number.isNaN(Date.parse(end))) return 'outlook_list_events: endDateTime must be ISO 8601.';
    const limit = clampInt(args?.limit, 25, 1, 100);
    const page = await graphPaged<any>(token, '/me/calendarView', {
      ...opts('calendar list', o.quick),
      query: { startDateTime: start, endDateTime: end, $select: EVENT_SELECT, $orderby: 'start/dateTime', $top: Math.min(limit, 50) },
      headers: { Prefer: 'outlook.timezone="UTC"' },
      maxItems: limit,
      maxPages: 3,
    });
    const head = `[Outlook Calendar — ${account} — ${page.items.length} event(s) ${start.slice(0, 16)}Z → ${end.slice(0, 16)}Z, times UTC${page.truncated ? '; MORE exist beyond this page — not a complete list' : ''}]`;
    if (!page.items.length) return `${head}\nNo events in that window.`;
    return `${head}\n${page.items.map(eventLine).join('\n')}`;
  });
}

export async function getEvent(userId: string, args: any): Promise<string> {
  return runRead(userId, 'outlook_get_event', async (token, account) => {
    const id = S(args?.eventId).trim();
    if (!id) return 'outlook_get_event needs eventId (from outlook_list_events).';
    const e: any = await graphRequest(token, `/me/events/${seg(id)}`, {
      operation: 'event read',
      query: { $select: `${EVENT_SELECT},body,attendees,recurrence` },
      headers: { Prefer: 'outlook.timezone="UTC", outlook.body-content-type="text"' },
    });
    const attendees: any[] = Array.isArray(e?.attendees) ? e.attendees : [];
    return [
      `[Outlook Event — ${account}]`,
      eventLine(e, 0).replace(/^1\. /, ''),
      ...(e?.webLink ? [`Link: ${e.webLink}`] : []),
      attendees.length ? `Attendees (${attendees.length}): ${attendees.map((a) => `${addr(a)}${a?.status?.response && a.status.response !== 'none' ? ` [${a.status.response}]` : ''}`).join(', ')}` : 'Attendees: none',
      ...(e?.recurrence ? [`Recurs: ${S(e.recurrence?.pattern?.type)}`] : []),
      '',
      clip(e?.body?.contentType === 'html' ? htmlToPlain(e.body.content) : S(e?.body?.content), BODY_MAX),
    ].join('\n');
  });
}

// ── Teams ────────────────────────────────────────────────────────────────────

export async function listTeams(userId: string, o: ReadOptions = {}): Promise<string> {
  return runRead(userId, 'teams_list_teams', async (token, account) => {
    const page = await graphPaged<any>(token, '/me/joinedTeams', { ...opts('teams list', o.quick), query: { $select: 'id,displayName,description' }, maxItems: 100, maxPages: 3 });
    const head = `[Teams — ${account} — ${page.items.length} joined team(s)${page.truncated ? '; more exist' : ''}]`;
    if (!page.items.length) return `${head}\nThe account has not joined any team.`;
    return `${head}\n${page.items.map((t, i) => `${i + 1}. ${S(t.displayName)} · teamId: ${t.id}${t.description ? ` · ${S(t.description).slice(0, 120)}` : ''}`).join('\n')}`;
  });
}

export async function listChannels(userId: string, args: any): Promise<string> {
  return runRead(userId, 'teams_list_channels', async (token) => {
    const teamId = S(args?.teamId).trim();
    if (!teamId) return 'teams_list_channels needs teamId (from teams_list_teams).';
    const page = await graphPaged<any>(token, `/teams/${seg(teamId)}/channels`, { operation: 'channel list', query: { $select: 'id,displayName,description,membershipType' }, maxItems: 200, maxPages: 3 });
    const head = `[Teams channels — team ${teamId} — ${page.items.length} channel(s)${page.truncated ? '; more exist' : ''}]`;
    if (!page.items.length) return `${head}\nNo channels visible to this account.`;
    return `${head}\n${page.items.map((c, i) => `${i + 1}. ${S(c.displayName)}${c.membershipType && c.membershipType !== 'standard' ? ` (${c.membershipType})` : ''} · channelId: ${c.id}`).join('\n')}`;
  });
}

function messageLines(items: any[]): string {
  return items.map((m, i) => {
    const who = S(m?.from?.user?.displayName || m?.from?.application?.displayName) || 'unknown';
    const text = m?.body?.contentType === 'html' ? htmlToPlain(m?.body?.content) : S(m?.body?.content);
    const kind = m?.messageType && m.messageType !== 'message' ? ` [${m.messageType}]` : '';
    return `${i + 1}. ${who} · ${when(m?.createdDateTime)}${kind} · id: ${m?.id}\n   ${clip(text.replace(/\n+/g, ' '), 600) || '(no text)'}`;
  }).join('\n');
}

export async function channelMessages(userId: string, args: any): Promise<string> {
  return runRead(userId, 'teams_channel_messages', async (token) => {
    const teamId = S(args?.teamId).trim();
    const channelId = S(args?.channelId).trim();
    if (!teamId || !channelId) return 'teams_channel_messages needs teamId and channelId (from teams_list_teams / teams_list_channels).';
    const limit = clampInt(args?.limit, 20, 1, 50);
    const page = await graphPaged<any>(token, `/teams/${seg(teamId)}/channels/${seg(channelId)}/messages`, { operation: 'channel messages read', query: { $top: limit }, maxItems: limit, maxPages: 1 });
    const head = `[Teams channel messages — ${page.items.length} recent message(s), newest first${page.truncated ? '; older messages exist' : ''}]`;
    return page.items.length ? `${head}\n${messageLines(page.items)}` : `${head}\nNo messages.`;
  });
}

export async function listChats(userId: string, args: any, o: ReadOptions = {}): Promise<string> {
  return runRead(userId, 'teams_list_chats', async (token, account) => {
    const limit = clampInt(args?.limit, 20, 1, 50);
    const page = await graphPaged<any>(token, '/me/chats', {
      ...opts('chat list', o.quick),
      query: { $select: 'id,topic,chatType,lastUpdatedDateTime,webUrl', $expand: 'members', $top: limit },
      maxItems: limit,
      maxPages: 1,
    });
    const head = `[Teams chats — ${account} — ${page.items.length} chat(s)${page.truncated ? '; more exist' : ''}]`;
    if (!page.items.length) return `${head}\nNo chats.`;
    return `${head}\n${page.items.map((c, i) => {
      const names = (Array.isArray(c.members) ? c.members : []).map((m: any) => S(m?.displayName)).filter(Boolean).slice(0, 6).join(', ');
      return `${i + 1}. ${S(c.topic) || names || '(untitled chat)'} (${S(c.chatType)}) · updated ${when(c.lastUpdatedDateTime)} · chatId: ${c.id}`;
    }).join('\n')}`;
  });
}

export async function chatMessages(userId: string, args: any): Promise<string> {
  return runRead(userId, 'teams_chat_messages', async (token) => {
    const chatId = S(args?.chatId).trim();
    if (!chatId) return 'teams_chat_messages needs chatId (from teams_list_chats).';
    const limit = clampInt(args?.limit, 20, 1, 50);
    const page = await graphPaged<any>(token, `/chats/${seg(chatId)}/messages`, { operation: 'chat messages read', query: { $top: limit, $orderby: 'createdDateTime desc' }, maxItems: limit, maxPages: 1 });
    const head = `[Teams chat messages — ${page.items.length} recent message(s), newest first${page.truncated ? '; older messages exist' : ''}]`;
    return page.items.length ? `${head}\n${messageLines(page.items)}` : `${head}\nNo messages.`;
  });
}

// ── OneDrive / SharePoint ────────────────────────────────────────────────────

const ITEM_SELECT = 'id,name,size,webUrl,lastModifiedDateTime,parentReference,file,folder';

function itemLine(it: any, i: number): string {
  const drive = S(it?.parentReference?.driveId);
  const kind = it?.folder ? `folder (${it.folder.childCount ?? '?'} items)` : `${S(it?.file?.mimeType) || 'file'}, ${kb(it?.size)}`;
  return `${i + 1}. ${S(it?.name)} — ${kind} · modified ${when(it?.lastModifiedDateTime)}\n   itemId: ${it?.id}${drive ? ` · driveId: ${drive}` : ''}${it?.webUrl ? ` · ${it.webUrl}` : ''}`;
}

export async function searchOneDrive(userId: string, args: any, o: ReadOptions = {}): Promise<string> {
  return runRead(userId, 'onedrive_search_files', async (token, account) => {
    const q = S(args?.query).trim();
    if (!q) return 'onedrive_search_files needs query.';
    const limit = clampInt(args?.limit, 15, 1, 50);
    const escaped = encodeURIComponent(q.replace(/'/g, "''"));
    const page = await graphPaged<any>(token, `/me/drive/root/search(q='${escaped}')`, { ...opts('OneDrive search', o.quick), query: { $select: ITEM_SELECT, $top: Math.min(limit, 50) }, maxItems: limit, maxPages: 2 });
    const head = `[OneDrive — ${account} — ${page.items.length} item(s) for "${q}"${page.truncated ? '; more exist' : ''}]`;
    return page.items.length ? `${head}\n${page.items.map(itemLine).join('\n')}` : `${head}\nNothing matched.`;
  });
}

export async function searchSharePoint(userId: string, args: any): Promise<string> {
  return runRead(userId, 'sharepoint_search_files', async (token, account) => {
    const q = S(args?.query).trim();
    if (!q) return 'sharepoint_search_files needs query.';
    const limit = clampInt(args?.limit, 15, 1, 50);
    const res: any = await graphRequest(token, '/search/query', {
      operation: 'SharePoint search',
      method: 'POST',
      json: { requests: [{ entityTypes: ['driveItem'], query: { queryString: q }, from: 0, size: limit }] },
    });
    const container = res?.value?.[0]?.hitsContainers?.[0];
    const hits: any[] = Array.isArray(container?.hits) ? container.hits : [];
    const more = container?.moreResultsAvailable === true;
    const head = `[SharePoint and OneDrive search — ${account} — ${hits.length} file(s) for "${q}"${typeof container?.total === 'number' ? ` of ~${container.total}` : ''}${more ? '; more exist' : ''}]`;
    if (!hits.length) return `${head}\nNothing matched.`;
    return `${head}\n${hits.map((h, i) => {
      const r = h?.resource ?? {};
      const summary = htmlToPlain(S(h?.summary)).replace(/\s+/g, ' ').slice(0, 200);
      return `${itemLine(r, i)}${summary ? `\n   ${summary}` : ''}`;
    }).join('\n')}`;
  });
}

const TEXT_EXT = /\.(txt|md|markdown|csv|tsv|json|xml|html?|ya?ml|log|ini|cfg|ts|js|py|sql|sh)$/i;

/** Extract text from downloaded bytes with the CHAT-8 extractors. */
export async function fileBytesToText(name: string, mime: string, buf: Buffer): Promise<string | null> {
  const n = S(name).toLowerCase();
  const m = S(mime).toLowerCase();
  const te = await import('../text-extract');
  if (n.endsWith('.docx') || m.includes('wordprocessingml')) return te.extractDocxText(buf);
  if (n.endsWith('.xlsx') || m.includes('spreadsheetml')) return te.extractXlsxText(buf);
  if (n.endsWith('.pptx') || m.includes('presentationml')) return te.extractPptxText(buf);
  if (n.endsWith('.pdf') || m === 'application/pdf') return te.extractPdfUploadText(buf, name);
  if (TEXT_EXT.test(n) || m.startsWith('text/') || m === 'application/json' || m === 'application/xml') return te.extractPlainText(buf);
  return null;
}

async function readDriveItem(token: string, base: string, label: string): Promise<string> {
  const meta: any = await graphRequest(token, base, { operation: 'file read', query: { $select: ITEM_SELECT } });
  if (meta?.folder) {
    const kids = await graphPaged<any>(token, `${base}/children`, { operation: 'folder list', query: { $select: ITEM_SELECT, $top: 50 }, maxItems: 50, maxPages: 1 });
    return `[${label} folder — ${S(meta.name)} — ${kids.items.length} item(s)${kids.truncated ? '; more exist' : ''}]\n${kids.items.map(itemLine).join('\n') || '(empty)'}`;
  }
  const head = `[${label} file — ${S(meta?.name)} (${S(meta?.file?.mimeType) || 'unknown type'}, ${kb(meta?.size)})${meta?.webUrl ? ` — ${meta.webUrl}` : ''}]`;
  if (Number(meta?.size) > FILE_BYTES_MAX) return `${head}\nToo large to read here (limit ${kb(FILE_BYTES_MAX)}) — open it from the link.`;
  const buf = await graphDownload(token, `${base}/content`, { operation: 'file download', maxBytes: FILE_BYTES_MAX });
  const text = await fileBytesToText(S(meta?.name), S(meta?.file?.mimeType), buf);
  if (text === null) return `${head}\nNo text extraction for this file type (docx, xlsx, pptx, pdf and plain-text files are supported) — open it from the link.`;
  return `${head}\n${clip(text, FILE_TEXT_MAX) || '(no text found)'}`;
}

export async function readOneDriveFile(userId: string, args: any): Promise<string> {
  return runRead(userId, 'onedrive_read_file', async (token) => {
    const itemId = S(args?.itemId).trim();
    const driveId = S(args?.driveId).trim();
    const path = S(args?.path).trim().replace(/^\/+/, '');
    let base: string;
    if (itemId) base = driveId ? `/drives/${seg(driveId)}/items/${seg(itemId)}` : `/me/drive/items/${seg(itemId)}`;
    else if (path) {
      if (path.split('/').some((p) => p === '..' || p === '.')) return 'onedrive_read_file: path may not contain "." or ".." segments.';
      base = `/me/drive/root:/${path.split('/').map(encodeURIComponent).join('/')}:`;
    } else return 'onedrive_read_file needs itemId (from onedrive_search_files) or a path in the user\'s OneDrive.';
    return readDriveItem(token, base, 'OneDrive');
  });
}

export async function readSharePointFile(userId: string, args: any): Promise<string> {
  return runRead(userId, 'sharepoint_read_file', async (token) => {
    const itemId = S(args?.itemId).trim();
    const driveId = S(args?.driveId).trim();
    if (!itemId || !driveId) return 'sharepoint_read_file needs driveId and itemId (both from sharepoint_search_files).';
    return readDriveItem(token, `/drives/${seg(driveId)}/items/${seg(itemId)}`, 'SharePoint');
  });
}

// ── writes ───────────────────────────────────────────────────────────────────

export interface MicrosoftWriteResult {
  ok: boolean;
  text: string;
  account?: string;
  reason?: string;
  ids?: Record<string, string>;
}

/** ISO 8601 / YYYY-MM-DD → Graph dateTimeTimeZone (offsets folded to UTC). */
export function toGraphDateTime(raw: string, tz?: string): { dateTime: string; timeZone: string; allDay: boolean } | null {
  const v = S(raw).trim();
  if (/^\d{4}-\d{2}-\d{2}$/.test(v)) return { dateTime: `${v}T00:00:00`, timeZone: tz || 'UTC', allDay: true };
  if (!/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}/.test(v)) return null;
  if (/(Z|[+-]\d{2}:?\d{2})$/i.test(v)) {
    const d = new Date(v);
    if (Number.isNaN(d.getTime())) return null;
    return { dateTime: d.toISOString().replace(/\.\d{3}Z$/, ''), timeZone: 'UTC', allDay: false };
  }
  return { dateTime: v.replace(/\.\d+$/, ''), timeZone: tz || 'UTC', allDay: false };
}

function eventPayload(args: any, partial: boolean): { body: Record<string, unknown> } | { error: string } {
  const out: Record<string, unknown> = {};
  if (args?.subject !== undefined) out.subject = S(args.subject);
  if (args?.body !== undefined) out.body = { contentType: 'text', content: S(args.body) };
  if (args?.location !== undefined) out.location = { displayName: S(args.location) };
  const tz = args?.timeZone ? S(args.timeZone) : undefined;
  if (args?.start !== undefined || args?.end !== undefined || !partial) {
    const s = toGraphDateTime(S(args?.start), tz);
    const e = toGraphDateTime(S(args?.end), tz);
    if (!s || !e) return { error: 'start and end must be ISO 8601 datetimes (or YYYY-MM-DD for an all-day event) — send both when changing the time.' };
    if (s.allDay !== e.allDay) return { error: 'start and end must both be dates (all-day) or both datetimes.' };
    let endDt = e.dateTime;
    if (s.allDay && endDt <= s.dateTime) endDt = `${new Date(Date.parse(`${s.dateTime}Z`) + 86_400_000).toISOString().slice(0, 10)}T00:00:00`;
    out.start = { dateTime: s.dateTime, timeZone: s.timeZone };
    out.end = { dateTime: endDt, timeZone: e.timeZone };
    out.isAllDay = s.allDay;
  }
  if (args?.attendees !== undefined) {
    const r = recipients(args.attendees);
    if ('error' in r) return { error: r.error };
    out.attendees = r.map((x) => ({ ...x, type: 'required' }));
  }
  if (args?.onlineMeeting === true) { out.isOnlineMeeting = true; out.onlineMeetingProvider = 'teamsForBusiness'; }
  if (!partial && !S(args?.subject).trim()) return { error: 'outlook_create_event needs subject, start and end.' };
  return { body: out };
}

async function runWrite(userId: string, tool: string, fn: (token: string, account: string) => Promise<MicrosoftWriteResult>): Promise<MicrosoftWriteResult> {
  const acct = await resolveMicrosoftForTool(userId, tool);
  if (!acct.ok) return { ok: false, text: acct.message, reason: acct.reason };
  try {
    const r = await fn(acct.token, acct.account);
    if (r.ok) logger.info(`Microsoft ${tool} ok for userId=${userId}`);
    return { account: acct.account, ...r };
  } catch (err) {
    return { ok: false, account: acct.account, text: graphErrorText(err, tool.replace(/_/g, ' ')), reason: err instanceof GraphApiError ? `http_${err.status || 'network'}` : 'error' };
  }
}

export async function runMicrosoftWrite(userId: string, tool: string, args: any): Promise<MicrosoftWriteResult> {
  const a = args && typeof args === 'object' ? args : {};
  switch (tool) {
    case 'outlook_send_mail':
    case 'outlook_create_draft': {
      const isDraft = tool === 'outlook_create_draft';
      const to = recipients(a.to);
      if ('error' in to) return { ok: false, text: `${tool}: ${to.error}.`, reason: 'invalid' };
      if (!isDraft && !to.length) return { ok: false, text: 'outlook_send_mail needs to, subject and body.', reason: 'invalid' };
      if (!S(a.subject).trim() || !S(a.body).trim()) return { ok: false, text: `${tool} needs subject and body.`, reason: 'invalid' };
      const cc = a.cc !== undefined ? recipients(a.cc) : [];
      const bcc = a.bcc !== undefined ? recipients(a.bcc) : [];
      if ('error' in cc) return { ok: false, text: `${tool}: cc ${cc.error}.`, reason: 'invalid' };
      if ('error' in bcc) return { ok: false, text: `${tool}: bcc ${bcc.error}.`, reason: 'invalid' };
      const message = {
        subject: S(a.subject),
        body: { contentType: 'Text', content: S(a.body) },
        toRecipients: to,
        ...(cc.length ? { ccRecipients: cc } : {}),
        ...(bcc.length ? { bccRecipients: bcc } : {}),
      };
      return runWrite(userId, tool, async (token, account) => {
        if (isDraft) {
          const d: any = await graphRequest(token, '/me/messages', { operation: 'draft create', method: 'POST', json: message });
          return { ok: true, text: `Draft saved in ${account}'s Outlook Drafts — draftId ${d?.id}${d?.webLink ? ` — ${d.webLink}` : ''}`, ids: { ...(d?.id ? { draftId: String(d.id) } : {}), ...(d?.webLink ? { link: String(d.webLink) } : {}) } };
        }
        await graphRequest(token, '/me/sendMail', { operation: 'mail send', method: 'POST', json: { message, saveToSentItems: true } });
        return { ok: true, text: `Email sent from ${account} to ${to.map((r) => r.emailAddress.address).join(', ')} — subject "${S(a.subject)}" (a copy is in Sent Items; Graph returns no message id for a send).`, ids: {} };
      });
    }
    case 'outlook_reply': {
      const id = S(a.messageId).trim();
      if (!id || !S(a.body).trim()) return { ok: false, text: 'outlook_reply needs messageId (from outlook_search_mail) and body.', reason: 'invalid' };
      const action = a.replyAll === true ? 'replyAll' : 'reply';
      return runWrite(userId, tool, async (token, account) => {
        await graphRequest(token, `/me/messages/${seg(id)}/${action}`, { operation: 'mail reply', method: 'POST', json: { comment: S(a.body) } });
        return { ok: true, text: `Reply${action === 'replyAll' ? ' to all' : ''} sent from ${account} on message ${id}.`, ids: { messageId: id } };
      });
    }
    case 'outlook_create_event':
    case 'outlook_update_event': {
      const isUpdate = tool === 'outlook_update_event';
      const eventId = S(a.eventId).trim();
      if (isUpdate && !eventId) return { ok: false, text: 'outlook_update_event needs eventId (from outlook_list_events).', reason: 'invalid' };
      const p = eventPayload(a, isUpdate);
      if ('error' in p) return { ok: false, text: `${tool}: ${p.error}`, reason: 'invalid' };
      if (isUpdate && !Object.keys(p.body).length) return { ok: false, text: 'outlook_update_event: nothing to change — pass at least one field.', reason: 'invalid' };
      return runWrite(userId, tool, async (token, account) => {
        const e: any = isUpdate
          ? await graphRequest(token, `/me/events/${seg(eventId)}`, { operation: 'event update', method: 'PATCH', json: p.body })
          : await graphRequest(token, '/me/events', { operation: 'event create', method: 'POST', json: p.body });
        const id = S(e?.id || eventId);
        return {
          ok: true,
          text: `${isUpdate ? 'Updated' : 'Created'} the Outlook event "${S(e?.subject ?? a.subject)}" in ${account}'s calendar — eventId ${id}${e?.webLink ? ` — ${e.webLink}` : ''}${Array.isArray((p.body as any).attendees) && (p.body as any).attendees.length ? ' (attendees receive the invitation)' : ''}`,
          ids: { ...(id ? { eventId: id } : {}), ...(e?.webLink ? { link: String(e.webLink) } : {}) },
        };
      });
    }
    case 'teams_post_channel_message': {
      const teamId = S(a.teamId).trim();
      const channelId = S(a.channelId).trim();
      const text = S(a.text);
      if (!teamId || !channelId || !text.trim()) return { ok: false, text: 'teams_post_channel_message needs teamId, channelId and text.', reason: 'invalid' };
      const reply = S(a.replyToMessageId).trim();
      const path = `/teams/${seg(teamId)}/channels/${seg(channelId)}/messages${reply ? `/${seg(reply)}/replies` : ''}`;
      return runWrite(userId, tool, async (token, account) => {
        const m: any = await graphRequest(token, path, { operation: 'channel post', method: 'POST', json: { body: { contentType: 'text', content: text } } });
        return { ok: true, text: `Posted to the Teams channel as ${account}${reply ? ' (thread reply)' : ''} — messageId ${m?.id}${m?.webUrl ? ` — ${m.webUrl}` : ''}`, ids: { ...(m?.id ? { messageId: String(m.id) } : {}), ...(m?.webUrl ? { link: String(m.webUrl) } : {}) } };
      });
    }
    case 'teams_send_chat_message': {
      const chatId = S(a.chatId).trim();
      const text = S(a.text);
      if (!chatId || !text.trim()) return { ok: false, text: 'teams_send_chat_message needs chatId (from teams_list_chats) and text.', reason: 'invalid' };
      return runWrite(userId, tool, async (token, account) => {
        const m: any = await graphRequest(token, `/chats/${seg(chatId)}/messages`, { operation: 'chat send', method: 'POST', json: { body: { contentType: 'text', content: text } } });
        return { ok: true, text: `Sent in the Teams chat as ${account} — messageId ${m?.id}`, ids: { ...(m?.id ? { messageId: String(m.id) } : {}) } };
      });
    }
    case 'onedrive_upload_file': {
      const name = S(a.name).trim();
      const content = S(a.content);
      if (!name || a.content === undefined) return { ok: false, text: 'onedrive_upload_file needs name and content.', reason: 'invalid' };
      if (/[\\/:*?"<>|#%]/.test(name) || name === '.' || name === '..') return { ok: false, text: 'onedrive_upload_file: name may not contain \\ / : * ? " < > | # % characters.', reason: 'invalid' };
      const folder = S(a.folderPath).trim().replace(/^\/+|\/+$/g, '');
      if (folder.split('/').some((p) => p === '..' || p === '.')) return { ok: false, text: 'onedrive_upload_file: folderPath may not contain "." or ".." segments.', reason: 'invalid' };
      const bytes = Buffer.from(content, 'utf8');
      if (bytes.length > UPLOAD_BYTES_MAX) return { ok: false, text: `onedrive_upload_file: content is ${kb(bytes.length)} — the limit here is ${kb(UPLOAD_BYTES_MAX)}.`, reason: 'too_large' };
      const conflict = ['rename', 'replace', 'fail'].includes(S(a.conflictBehavior)) ? S(a.conflictBehavior) : 'rename';
      const full = [...(folder ? folder.split('/') : []), name].map(encodeURIComponent).join('/');
      return runWrite(userId, tool, async (token, account) => {
        const it: any = await graphRequest(token, `/me/drive/root:/${full}:/content`, {
          operation: 'OneDrive upload', method: 'PUT', rawBody: bytes,
          contentType: S(a.mimeType) || 'text/plain; charset=utf-8',
          query: { '@microsoft.graph.conflictBehavior': conflict },
        });
        return { ok: true, text: `Uploaded "${S(it?.name || name)}" to ${account}'s OneDrive${folder ? ` (/${folder})` : ''} — fileId ${it?.id}${it?.webUrl ? ` — ${it.webUrl}` : ''}`, ids: { ...(it?.id ? { fileId: String(it.id) } : {}), ...(it?.webUrl ? { link: String(it.webUrl) } : {}) } };
      });
    }
    default:
      return { ok: false, text: `Unknown Microsoft 365 write tool: ${tool}`, reason: 'unknown_tool' };
  }
}

/** Dispatch one Microsoft READ tool by name. Always resolves to a string. */
export async function runMicrosoftRead(userId: string, tool: string, args: any): Promise<string> {
  const a = args && typeof args === 'object' ? args : {};
  switch (tool) {
    case 'outlook_search_mail': return searchMail(userId, a);
    case 'outlook_read_mail': return readMail(userId, a);
    case 'outlook_list_events': return listEvents(userId, a);
    case 'outlook_get_event': return getEvent(userId, a);
    case 'teams_list_teams': return listTeams(userId);
    case 'teams_list_channels': return listChannels(userId, a);
    case 'teams_channel_messages': return channelMessages(userId, a);
    case 'teams_list_chats': return listChats(userId, a);
    case 'teams_chat_messages': return chatMessages(userId, a);
    case 'onedrive_search_files': return searchOneDrive(userId, a);
    case 'onedrive_read_file': return readOneDriveFile(userId, a);
    case 'sharepoint_search_files': return searchSharePoint(userId, a);
    case 'sharepoint_read_file': return readSharePointFile(userId, a);
    default: return `Unknown Microsoft 365 tool: ${tool}`;
  }
}

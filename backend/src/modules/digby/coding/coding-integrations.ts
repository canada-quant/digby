/**
 * Digby Code — integration tools (parity with chat Digby's connectors).
 *
 * Chat Digby reaches GitHub / Google / Slack / Asana / X / Xero / Plaid /
 * iMessage by intent-detecting the user's message and injecting fetched context.
 * An AGENT is better served by CALLABLE tools, so we expose the same per-user
 * MCP clients as coding tools the agent can invoke when it needs external
 * context (read a linked GitHub issue, the Slack thread that describes the
 * feature, the Asana task, a design doc, an invoice, a bank balance).
 *
 * Every client takes the userId and returns a pre-formatted string (and an empty
 * string when the user hasn't connected that integration) — so this is a thin,
 * best-effort wrapper: not-connected / no-match degrades to a helpful message,
 * never an error that breaks the run. Reads are best-effort; the WRITES
 * (Google 2026-09-23, the #26 connector set 2026-09-24) answer a JSON envelope
 * and key their human-turn anchor off ctx.userTurnAt — the ONE guard this
 * layer has (integration tools bypass the platform gates; see agent.ts).
 */

import * as github from '../github/github-mcp';
import { stripPgUnsafe } from '../memory/text-utils';
const sanitizeExtractedDocumentText = (s: string) => stripPgUnsafe(String(s ?? '')).replace(/[\u202A-\u202E\u2066-\u2069]|[\u{E0000}-\u{E007F}]/gu, '');
const sanitizeSingleLineLabel = (s: string) => sanitizeExtractedDocumentText(s).replace(/[\r\n]+/g, ' ').trim();
import * as google from '../google/google-mcp';
import * as slack from '../slack/slack-mcp';
import {
  parseSlackPositiveInt, parseSlackChannel, parseSlackText,
  parseSlackThreadTs, parseSlackTypes, parseSlackTimestampOrIso,
} from '../slack/slack-validation';
import * as discord from '../discord/discord-mcp';
import * as asana from '../asana/asana-mcp';
import {
  parseAsanaExecutorId,
  parseAsanaDueOn,
  parseAsanaAssignee,
  parseAsanaText,
} from '../asana/asana-validation';
import * as x from '../x/x-mcp';
import {
  parseXHandle, parseXTweetId, parseXWoeid, parseXText,
} from '../x/x-validation';
import * as xero from '../xero/xero-mcp';
import * as plaid from '../plaid/plaid-mcp';
import { selectAgent, agentDisplayName } from '../imessage/imessage.service';
import { agentBroker, IMESSAGE_READ_DISPATCH_TIMEOUT_MS } from '../imessage/agent-link';
import { agentPlatform, hasCapability } from '../imessage/agent-capabilities';
// The owner's daily iMessage send budget — a leaf shared with the inbound reply path (B1 port).
import { imessageSendSlot } from '../imessage/imessage-send-cap';
import { readAppleCalendar, appleCalendarStateLine, appleCalendarDeviceTag } from '../calendar/apple-calendar';
import logger from '../../../utils/logger';
// The single saveTo:'file' predicate — shared with the replay-safety /
// write-ack guards so the executor's dispatch and tool-call-leak's
// classification can never drift apart (review round 2, 9fa35328: a strict
// dispatch next to the guards' lenient trim+lowercase made an off-case
// 'FILE' render inline as a read while the guard flagged it a write).
import { isGmailAttachmentSaveCall } from '../chat-agent/tool-call-leak';

const S = (o: any) => (typeof o === 'string' ? o : String(o ?? ''));
const labelArg = (args: any): string | undefined => (args?.label ? S(args.label) : undefined);
/**
 * A numeric arg that must stay ABSENT when the caller did not send it — so the
 * wrapper's own defaults apply (ticket 77db3707: plaid_get_transactions' lesson
 * applies here too, a truthiness/`Number()` check would turn an omitted `offset`
 * into 0 AND a meaningful 0 into a default). NaN / non-finite is "not provided".
 */
const optionalCountArg = (v: any): number | undefined => {
  if (v === undefined || v === null || v === '') return undefined;
  const n = Number(v);
  return Number.isFinite(n) ? n : undefined;
};

type Validated<T> = { ok: true; value: T } | { ok: false; error: string };

const STRICT_ISO_DATE_PREFIX_RE = /^(\d{4})-(\d{2})-(\d{2})(?:[T\s]\d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?(?:Z|[+-]\d{2}:?\d{2})?)?$/;
const GITHUB_SLUG_RE = /^[A-Za-z0-9._-]{1,100}$/;

function isRealCalendarYmd(year: number, month: number, day: number): boolean {
  if (month < 1 || month > 12 || day < 1 || day > 31) return false;
  const d = new Date(Date.UTC(year, month - 1, day));
  return d.getUTCFullYear() === year && d.getUTCMonth() === month - 1 && d.getUTCDate() === day;
}

function parseStrictOptionalInt(
  raw: unknown,
  field: string,
  min: number,
  max: number,
  tool: string,
): Validated<number | undefined> {
  if (raw === undefined || raw === null || raw === '') return { ok: true, value: undefined };
  if (typeof raw === 'boolean' || typeof raw === 'object') {
    return { ok: false, error: `Tool ${tool} failed: ${field} must be an integer between ${min} and ${max}.` };
  }
  const str = typeof raw === 'string' ? raw.trim() : String(raw);
  if (!/^-?\d+$/.test(str)) {
    return { ok: false, error: `Tool ${tool} failed: ${field} must be an integer between ${min} and ${max}.` };
  }
  const n = Number(str);
  if (!Number.isSafeInteger(n) || n < min || n > max) {
    return { ok: false, error: `Tool ${tool} failed: ${field} must be an integer between ${min} and ${max}.` };
  }
  return { ok: true, value: n };
}

function parseOptionalDaysArg(raw: unknown, field: string, tool: string): Validated<number | undefined> {
  if (raw === undefined || raw === null || raw === '') return { ok: true, value: undefined };
  if (typeof raw === 'boolean' || typeof raw === 'object') {
    return { ok: false, error: `Tool ${tool} failed: ${field} must be a non-negative number of days (0–3650).` };
  }
  const n = Number(raw);
  if (!Number.isFinite(n) || n < 0 || n > 3650) {
    return { ok: false, error: `Tool ${tool} failed: ${field} must be a non-negative number of days (0–3650).` };
  }
  return { ok: true, value: n };
}

function parseStrictIsoDatetime(
  raw: unknown,
  field: string,
  tool: string,
): Validated<{ iso: string; ms: number } | undefined> {
  if (raw === undefined || raw === null || raw === '') return { ok: true, value: undefined };
  if (typeof raw !== 'string') {
    return { ok: false, error: `Tool ${tool} failed: ${field} must be a valid ISO 8601 date or datetime.` };
  }
  const trimmed = raw.trim();
  if (!trimmed) return { ok: true, value: undefined };
  const m = STRICT_ISO_DATE_PREFIX_RE.exec(trimmed);
  if (!m) {
    return { ok: false, error: `Tool ${tool} failed: ${field} must be a valid ISO 8601 date or datetime.` };
  }
  const year = Number(m[1]);
  const month = Number(m[2]);
  const day = Number(m[3]);
  if (!isRealCalendarYmd(year, month, day)) {
    return { ok: false, error: `Tool ${tool} failed: ${field} must be a real calendar date in ISO 8601 format.` };
  }
  const ms = Date.parse(trimmed);
  if (!Number.isFinite(ms)) {
    return { ok: false, error: `Tool ${tool} failed: ${field} must be a valid ISO 8601 date or datetime.` };
  }
  return { ok: true, value: { iso: trimmed, ms } };
}

function parseGitHubOwnerRepo(
  args: Record<string, any>,
  tool: string,
): Validated<{ owner: string; repo: string }> {
  const owner = typeof args.owner === 'string' ? args.owner.trim() : '';
  const repo = typeof args.repo === 'string' ? args.repo.trim().replace(/\.git$/, '') : '';
  if (!owner || !repo || !GITHUB_SLUG_RE.test(owner) || !GITHUB_SLUG_RE.test(repo) || owner === '.' || owner === '..' || repo === '.' || repo === '..') {
    return { ok: false, error: `Tool ${tool} failed: owner and repo must be valid GitHub names.` };
  }
  return { ok: true, value: { owner, repo } };
}

function parseGitHubStateArg(raw: unknown, tool: string): Validated<string | undefined> {
  if (raw === undefined || raw === null || raw === '') return { ok: true, value: undefined };
  if (typeof raw !== 'string') {
    return { ok: false, error: `Tool ${tool} failed: state must be one of open, closed, or all.` };
  }
  const normalized = raw.trim().toLowerCase();
  if (normalized !== 'open' && normalized !== 'closed' && normalized !== 'all') {
    return { ok: false, error: `Tool ${tool} failed: state must be one of open, closed, or all.` };
  }
  return { ok: true, value: normalized };
}
const plaidTxFilter = (args: Record<string, any>): plaid.PlaidTransactionsFilter | undefined => (
  args.startDate !== undefined && args.startDate !== null
  || args.endDate !== undefined && args.endDate !== null
  || args.accountIds !== undefined && args.accountIds !== null
  || args.query !== undefined && args.query !== null
) ? { startDate: args.startDate, endDate: args.endDate, accountIds: args.accountIds, query: args.query } : undefined;
/** github_get_file_contents answer ceiling — GitHub's contents API serves files up to 1 MB. */
const GITHUB_FILE_READ_MAX_CHARS = 120_000;

/**
 * Google reads resolve the account FIRST so failures are actionable instead of
 * the generic notFound conflation: not-connected, token-refresh-failed, and
 * label-not-found (which LISTS the valid labels — the only discovery surface
 * the model has) each produce their own message. Returns null when resolution
 * succeeded and the read itself should run.
 */
async function googleReadPrecheck(userId: string, args: any): Promise<string | null> {
  const resolution = await google.resolveGoogleAccount(userId, labelArg(args));
  return resolution.ok ? null : resolution.message;
}

// Schemas/names live in ./integration-tool-schema (dependency-free) so roles.ts and
// tests can import them without the env-dependent wrapper chain. Re-exported here
// for existing consumers (agent.ts, tests).
import { INTEGRATION_TOOL_SCHEMA, INTEGRATION_TOOL_NAMES, isIntegrationTool, GOOGLE_WRITE_TOOL_NAMES, HUMAN_TURN_GOOGLE_WRITES, googleWriteToolsDisabled, CONNECTOR_WRITE_TOOL_NAMES, HUMAN_TURN_CONNECTOR_WRITES, connectorWriteToolsDisabled, githubFileReadToolDisabled, githubFileNotFoundNote } from './integration-tool-schema';
import { MICROSOFT_TOOL_NAMES, MICROSOFT_WRITE_TOOL_NAMES, microsoftGraphToolsEnabled } from './integration-tool-schema';
import { recordLoopMetric, LOOP_METRIC_KINDS } from '../platform/loop-metrics.service';
export { INTEGRATION_TOOL_SCHEMA, INTEGRATION_TOOL_NAMES, isIntegrationTool, GOOGLE_WRITE_TOOL_NAMES };

/** Execute an integration tool for a user. Always resolves to a string. */
export interface IntegrationToolContext {
  /** Set on human-attended runs (the anchor every outward-facing write keys on). */
  userTurnAt?: Date;
  /** The run's project (coding sessions and chat seats both thread it, 99145890):
   *  the gmail_get_attachment auto-ingest hook needs it to know WHICH project's
   *  knowledge base (if any) has autoIngestGmailAttachments enabled. */
  projectId?: string | null;
  /** The run's session/chat id — the auto-ingest hook's rate-slot subject. */
  sessionId?: string | null;
  /**
   * The executor-classified machine trigger (agent.ts ToolContext.machineTriggered).
   * Read by the Microsoft 365 writes (AGT-3, port wave B): a machine run gets the
   * read-only Microsoft tools, even when a userTurnAt rides along.
   */
  machineTriggered?: boolean;
  /**
   * eefc1c60 (cb8f86ba doctrine): whether THIS run's post-narrowing tool set
   * can execute delete_document. The agent loop sets it off the same schema
   * list ToolCache.setQuotaRemedy reads, so the gmail_get_attachment
   * saveTo:'file' quota refusal names only a remedy the calling run can
   * execute. Unset = the caller cannot know (machine runners, staged-card
   * re-calls) → the historical message.
   */
  deleteDocumentExecutable?: boolean;
}

/** The JSON envelope every Google WRITE answers with — the verifier / receipt parsers read `ids`. */
function googleWriteEnvelope(tool: string, r: { ok: boolean; text: string; account?: string; reason?: string }): string {
  const ids: Record<string, string> = {};
  const m = /\b(documentId|spreadsheetId|presentationId|fileId|folderId|messageId|draftId|eventId|labelId|filterId) ([A-Za-z0-9_-]{3,})/g;
  let x: RegExpExecArray | null;
  while ((x = m.exec(r.text)) !== null) ids[x[1]] = x[2];
  // google-mcp's gmail_create_draft and gmail_send_email return the bare ID
  // token (e.g. "r-823491234" / "18f0abc") without a "draftId "/"messageId "
  // prefix — capture it into `ids` so receipts, calibration, and follow-up
  // draft updates always receive the exact ID.
  const trimmed = String(r.text ?? '').trim();
  const isBareId = r.ok && /^[A-Za-z0-9_-]{3,}$/.test(trimmed);
  if (isBareId && tool === 'gmail_create_draft' && !ids.draftId) ids.draftId = trimmed;
  if (isBareId && tool === 'gmail_send_email' && !ids.messageId) ids.messageId = trimmed;
  // (ticket 8d799b82, review F2) messageId is a SEND-ONLY token on
  // gmail_manage_draft: the update branch echoes the caller-controlled
  // subject, so a subject containing "messageId <hex>" would plant a forged
  // send signature on an entry that never sent (and the send fallback writes
  // 'sent' when the API returns no id). Only the tool-composed
  // "Sent Gmail draft —" line prefix may carry it — that prefix is fixed by
  // gmailManageDraft and unreachable from caller input. The action-verifier's
  // draft-send tiers additionally vouch from a send-line WITNESS, not from
  // these ids, so the two layers are independent.
  if (tool === 'gmail_manage_draft' && ids.messageId && !/^Sent Gmail draft\b/.test(r.text)) {
    delete ids.messageId;
  }
  const link = /(https:\/\/\S+)/.exec(r.text)?.[1];
  if (link) ids.link = link;
  const message = r.ok && tool === 'gmail_create_draft' && ids.draftId && trimmed === ids.draftId
    ? `Draft created — draftId ${ids.draftId}. To revise this draft later, call gmail_manage_draft with action="update" and draftId="${ids.draftId}".`
    : r.text;
  return JSON.stringify({ ok: r.ok, tool, ...(r.account ? { account: r.account } : {}), ...(r.reason ? { reason: r.reason } : {}), ids, message }, null, 1);
}

/** Envelope for the #26 connector writes — ids harvested from the MCP text. */
function connectorWriteEnvelope(tool: string, ok: boolean, text: string, extra: Record<string, unknown> = {}): string {
  const ids: Record<string, string> = {};
  const m = /\b(taskId|ts|tweetId|messageId) ([A-Za-z0-9_.-]{4,})/g;
  let x: RegExpExecArray | null;
  while ((x = m.exec(text)) !== null) ids[x[1]] = x[2];
  const link = /(https:\/\/\S+)/.exec(text)?.[1];
  if (link) ids.link = link;
  return JSON.stringify({ ok, tool, ...extra, ids, message: text }, null, 1);
}
/** One loop_metrics row per stale-id-fallback resolution (telemetry never breaks the tool). */
function gmailAutoIngestDisabled(): boolean {
  const v = String(process.env.GMAIL_AUTO_INGEST_DISABLED ?? '').trim().toLowerCase();
  return v === '1' || v === 'true' || v === 'on';
}

function recordStaleAttachmentMetric(messageId: string): void {
  try { recordLoopMetric({ kind: LOOP_METRIC_KINDS.GMAIL_STALE_ATTACHMENT_ID, meta: { messageId } }); } catch { /* telemetry never breaks the tool */ }
}

/**
 * saveTo:'file' rendering (ticket 9fa35328): persist the ORIGINAL bytes behind
 * a raw fetch and answer with the fileId manifest — never the base64. A
 * non-envelope answer (text-like / oversize / surfaced failure) refuses
 * honestly instead of storing a restatement as if it were the document.
 */
function safeAnswerPreview(result: string): string {
  const firstLine = String(result).split('\n', 1)[0] ?? '';
  // Never echo a payload: a transport-truncated envelope JSON could carry a
  // long base64 run into the transcript (bounded but pointless). JSON-ish or
  // base64-heavy first lines become an explicit marker (review nit, 9fa35328).
  if (/^\s*[{[]/.test(firstLine) || /[A-Za-z0-9+/]{60,}/.test(firstLine)) return '(payload omitted — unparseable answer)';
  return firstLine.slice(0, 160);
}
async function gmailAttachmentSaveToText(
  userId: string,
  raw: google.GmailAttachmentRaw,
  messageId: string,
  ctx: IntegrationToolContext,
): Promise<string> {
  if (!raw.ok) {
    return raw.result || 'No matching Gmail attachment — verify the messageId/attachmentId from gmail_search or gmail_get_message.';
  }
  // Preserve the server's resolution markers (tickets 9a818013/a7f6c4e4) so the
  // stale-id metric — which keys on 'stale-id-fallback' surviving the rebuild —
  // still fires in this mode.
  const markers: string[] = [];
  try {
    const env = JSON.parse(raw.result);
    if (env?.resolvedVia) markers.push(`Resolved: ${env.resolvedVia}`);
    if (env?.sizeAmbiguous && env?.ambiguityNote) markers.push(`Note: ${env.ambiguityNote}`);
  } catch { /* not JSON — the non-envelope branch speaks for itself */ }
  if (!raw.envelope) {
    const preview = safeAnswerPreview(raw.result);
    return `NOT SAVED: this gmail_get_attachment answer carries no original bytes — it is a text-like attachment (returned inline), an oversize notice, or a surfaced download failure. Re-call WITHOUT saveTo to read it inline; create_document can turn inline text into a file when a file is what is needed.${markers.length ? `\n${markers.join('\n')}` : ''}${preview ? `\nAnswer: ${preview}` : ''}`;
  }
  const saved = await google.saveGmailAttachmentAsGeneratedFile(userId, raw.result, { chatId: ctx.sessionId ?? null, deleteDocumentExecutable: ctx.deleteDocumentExecutable });
  if (!saved.ok) return `NOT SAVED — ${saved.message}`;
  const f = saved.file;
  return [
    `Filename: ${f.filename}`,
    `MimeType: ${f.mimeType}`,
    `Size: ${f.bytes} bytes`,
    `messageId: ${messageId}`,
    ...markers,
    ``,
    `── Saved as generated file ──`,
    `fileId: ${f.id}`,
    ``,
    `The ORIGINAL attachment bytes are stored server-side as a Digby file on the user's Files page (owner-scoped) — nothing was inlined into this conversation. Use this fileId with the Gmail write tools' attachments {fileId} form, add_knowledge_file (full extraction), fill_pdf_form (PDFs), update_document and list_files. To READ the attachment's content, fetch it WITHOUT saveTo — the saved row holds the original bytes, not extracted text (read_document on it returns metadata only). Reuse the fileId — do not re-download the attachment.`,
  ].join('\n');
}

export async function executeIntegrationTool(userId: string, name: string, args: any, ctx: IntegrationToolContext = {}): Promise<string> {
  // P2 Gmail draft consistency: accept `gmail_update_draft` as a clean alias
  // for `gmail_manage_draft({ action: 'update', ... })`.
  if (name === 'gmail_update_draft') {
    name = 'gmail_manage_draft';
    args = { ...(args && typeof args === 'object' ? args : {}), action: 'update' };
  }
  // Only for a wrapper's '' (not connected / genuinely nothing matched): since 2026-10-04 a FAILED
  // read returns its own one-line reason (integrations/integration-error.ts; Xero: XeroApiError),
  // which passes through the `||` below untouched.
  const notFound = (svc: string) => `No result from ${svc} — the integration may not be connected (Settings → Integrations) or nothing matched.`;
  // ── Connector WRITE tools (capability gap #26, 2026-09-24) ──
  if (CONNECTOR_WRITE_TOOL_NAMES.includes(name)) {
    if (connectorWriteToolsDisabled()) return JSON.stringify({ ok: false, tool: name, reason: 'disabled', message: 'Connector write tools are switched off on this instance.' });
    if (HUMAN_TURN_CONNECTOR_WRITES.has(name) && !ctx.userTurnAt) {
      return JSON.stringify({ ok: false, tool: name, reason: 'machine_run', message: `NOT SENT: a machine-triggered run may not ${name === 'x_post' ? 'post on X' : name === 'slack_post_message' ? 'post to Slack' : name.startsWith('discord_') ? 'send a Discord message' : 'send an iMessage'} on the user's behalf. It needs a human-attended turn where the user asked for it — put the draft text in your answer and say so.` }, null, 1);
    }
    const note = (ok: boolean, text: string, extra: Record<string, unknown> = {}) => connectorWriteEnvelope(name, ok, text, extra);
    try {
      if (name === 'imessage_send') {
        const to = S(args?.to).trim(); const text = S(args?.text);
        if (!to || !text) return note(false, 'imessage_send needs `to` (a phone/email handle) and `text`.', { reason: 'invalid' });
        const slot = await imessageSendSlot(userId);
        if (!slot.ok) return note(false, `NOT SENT: this account already sent ${slot.cap} iMessages today (IMESSAGE_SEND_DAILY_CAP).`, { reason: 'rate_limited' });
        const selection = await selectAgent(userId, args?.device ? S(args.device) : undefined);
        if (!selection.agent) return note(false, `NOT SENT: iMessage isn't available — ${selection.error || 'no paired Mac is online.'}`, { reason: 'no_agent' });
        const device = agentDisplayName(selection.agent);
        const result = await agentBroker.dispatch(selection.agent.id, 'send_message', { to, text }, 20_000);
        const body = typeof result === 'string' ? result : JSON.stringify(result ?? null);
        return note(true, `Sent via ${device} to ${to}: ${body}`, { device });
      }
      if (name === 'slack_post_message') {
        const ch = parseSlackChannel(args?.channel, name);
        if (!ch.ok) return note(false, ch.error, { reason: 'invalid' });
        const msg = parseSlackText(args?.text, 'text', name);
        if (!msg.ok) return note(false, msg.error, { reason: 'invalid' });
        const ts = parseSlackThreadTs(args?.thread_ts, name);
        if (!ts.ok) return note(false, ts.error, { reason: 'invalid' });
        const r = await slack.postMessage(userId, ch.value, msg.value, ts.value);
        if (r === null) return note(false, 'NOT POSTED: Slack is not connected for this user (Account → Integrations) or the Slack service did not answer.', { reason: 'not_connected' });
        const isValidationErr = /^Tool\s+slack_\w+\s+failed:/i.test(r);
        const isErr = isValidationErr || /^Error/i.test(r);
        return note(!isErr, r, isErr ? { reason: /chat:write|missing_scope/i.test(r) ? 'missing_scopes' : isValidationErr ? 'invalid' : 'call_failed' } : {});
      }
      if (name === 'discord_send_message' || name === 'discord_send_dm') {
        const isDm = name === 'discord_send_dm';
        const targetField = isDm ? 'userId' : 'channelId';
        const target = discord.parseDiscordSnowflake(isDm ? args?.userId : args?.channelId, targetField, name, true);
        if (!target.ok) return note(false, target.error, { reason: 'invalid' });
        const msg = discord.parseDiscordMessageText(args?.text, 'text', name);
        if (!msg.ok) return note(false, msg.error, { reason: 'invalid' });
        const r = isDm ? await discord.sendDm(target.value, msg.value) : await discord.sendMessage(target.value, msg.value);
        if (r === null) return note(false, 'NOT SENT: the Discord integration is not configured for this instance (admin: DISCORD_BOT_TOKEN + discord-mcp container) or the Discord service did not answer.', { reason: 'not_connected' });
        const isValidationErr = /^Tool\s+discord_\w+\s+failed:/i.test(r);
        const isErr = isValidationErr || /^Error/i.test(r);
        return note(!isErr, r, isErr ? { reason: /401|403|Missing Permissions/i.test(r) ? 'missing_permissions' : isValidationErr ? 'invalid' : 'call_failed' } : {});
      }
      if (name === 'asana_create_task' || name === 'asana_update_task') {
        let r: string | null;
        if (name === 'asana_create_task') {
          const taskName = parseAsanaText(args?.name, 'name', name);
          if (!taskName.ok) return note(false, taskName.error, { reason: 'invalid' });
          if (args?.notes !== undefined && typeof args.notes !== 'string') {
            return note(false, 'Tool asana_create_task failed: notes must be a string.', { reason: 'invalid' });
          }
          const project = parseAsanaExecutorId(args?.project, 'project', name, false);
          if (!project.ok) return note(false, project.error, { reason: 'invalid' });
          const workspace = parseAsanaExecutorId(args?.workspace, 'workspace', name, false);
          if (!workspace.ok) return note(false, workspace.error, { reason: 'invalid' });
          const dueOn = parseAsanaDueOn(args?.dueOn, name, false);
          if (!dueOn.ok) return note(false, dueOn.error, { reason: 'invalid' });
          const assignee = parseAsanaAssignee(args?.assignee, name);
          if (!assignee.ok) return note(false, assignee.error, { reason: 'invalid' });
          r = await asana.createTask(userId, {
            name: taskName.value,
            ...(args?.notes !== undefined ? { notes: args.notes } : {}),
            ...(project.value ? { project: project.value } : {}),
            ...(workspace.value ? { workspace: workspace.value } : {}),
            ...(dueOn.value ? { dueOn: dueOn.value } : {}),
            ...(assignee.value ? { assignee: assignee.value } : {}),
          });
        } else {
          const taskId = parseAsanaExecutorId(args?.taskId, 'taskId', name, true);
          if (!taskId.ok) return note(false, taskId.error, { reason: 'invalid' });
          if (args?.name !== undefined) {
            const n = parseAsanaText(args.name, 'name', name);
            if (!n.ok) return note(false, n.error, { reason: 'invalid' });
          }
          if (args?.notes !== undefined && typeof args.notes !== 'string') {
            return note(false, 'Tool asana_update_task failed: notes must be a string.', { reason: 'invalid' });
          }
          if (args?.completed !== undefined && typeof args.completed !== 'boolean') {
            return note(false, 'Tool asana_update_task failed: completed must be a boolean.', { reason: 'invalid' });
          }
          const dueOn = parseAsanaDueOn(args?.dueOn, name, true);
          if (!dueOn.ok) return note(false, dueOn.error, { reason: 'invalid' });
          const updates: { name?: string; notes?: string; completed?: boolean; dueOn?: string | null } = {
            ...(args?.name !== undefined ? { name: args.name } : {}),
            ...(args?.notes !== undefined ? { notes: args.notes } : {}),
            ...(args?.completed !== undefined ? { completed: args.completed } : {}),
            ...(dueOn.value !== undefined ? { dueOn: dueOn.value } : {}),
          };
          if (Object.keys(updates).length === 0) {
            return note(false, 'Tool asana_update_task failed: provide at least one field to update (name, notes, completed, or dueOn).', { reason: 'invalid' });
          }
          r = await asana.updateTask(userId, taskId.value, updates);
        }
        if (r === null) return note(false, 'NOT DONE: Asana is not connected for this user (Account → Integrations) or the Asana service did not answer.', { reason: 'not_connected' });
        const isValidationErr = /^Tool\s+asana_\w+\s+failed:/i.test(r);
        const isErr = isValidationErr || /^Error/i.test(r);
        return note(!isErr, r, isErr ? { reason: isValidationErr ? 'invalid' : 'call_failed' } : {});
      }
      if (name === 'x_post') {
        const msg = parseXText(args?.text, 'text', name);
        if (!msg.ok) return note(false, msg.error, { reason: 'invalid' });
        const reply = parseXTweetId(args?.replyToTweetId, 'replyToTweetId', name, false);
        if (!reply.ok) return note(false, reply.error, { reason: 'invalid' });
        const quote = parseXTweetId(args?.quoteTweetId, 'quoteTweetId', name, false);
        if (!quote.ok) return note(false, quote.error, { reason: 'invalid' });
        if (args?.label !== undefined && args?.label !== null && (typeof args.label !== 'string' || !args.label.trim())) {
          return note(false, 'Tool x_post failed: label must be a non-empty string.', { reason: 'invalid' });
        }
        const label = typeof args?.label === 'string' ? args.label.trim() : undefined;
        const r = await x.postTweet(userId, msg.value, { ...(label ? { label } : {}), ...(reply.value ? { replyToTweetId: reply.value } : {}), ...(quote.value ? { quoteTweetId: quote.value } : {}) });
        if (r === null) return note(false, 'NOT POSTED: the user has not connected an X account (Account → Integrations) or the X service did not answer.', { reason: 'not_connected' });
        const isValidationErr = /^Tool\s+x_\w+\s+failed:/i.test(r);
        const isErr = isValidationErr || /^(Error|Cannot post)/i.test(r);
        return note(!isErr, r, isErr ? { reason: isValidationErr ? 'invalid' : 'call_failed' } : {});
      }
    } catch (e: any) {
      return note(false, `${name} failed: ${String(e?.message ?? e).slice(0, 200)}`, { reason: 'error' });
    }
  }
  // ── Microsoft 365 tools (AGT-3 — public 4196ccb / #107, port wave B) ──
  // Loaded lazily: the Graph client + token store are only paid for by a run
  // that calls one. EVERY Microsoft write refuses on a machine run BEFORE any
  // lookup (production: machine runs get the read-only Microsoft tools — the
  // write schemas are not even offered there, agent.ts); the user's approval
  // rules ran upstream (agent.ts gateIntegrationWrite).
  if (MICROSOFT_TOOL_NAMES.includes(name)) {
    if (!microsoftGraphToolsEnabled()) return JSON.stringify({ ok: false, tool: name, reason: 'not_configured', message: 'Microsoft 365 is not set up on this Digby instance (an admin registers an Entra ID app and sets MS_GRAPH_CLIENT_ID) — reconnecting will not help.' });
    const isWrite = MICROSOFT_WRITE_TOOL_NAMES.includes(name);
    if (isWrite && (!ctx.userTurnAt || ctx.machineTriggered === true)) {
      const what = name.startsWith('teams_') ? 'post or send a Teams message'
        : name === 'outlook_send_mail' || name === 'outlook_reply' ? 'send email'
          : name === 'onedrive_upload_file' ? 'upload to OneDrive'
            : name === 'outlook_create_draft' ? 'save an Outlook draft' : 'change the Outlook calendar';
      return JSON.stringify({ ok: false, tool: name, reason: 'machine_run', message: `NOT DONE: a scheduled or automatic run may not ${what} on the user's behalf — machine runs get read-only Microsoft 365 tools. It needs a human-attended turn where the user asked for it — put the draft in your answer and say so.` }, null, 1);
    }
    try {
      const ms = await import('../microsoft/microsoft-graph');
      if (!isWrite) return await ms.runMicrosoftRead(userId, name, args);
      const r = await ms.runMicrosoftWrite(userId, name, args);
      if (r.ok) {
        if (name === 'outlook_create_draft') {
          void import('../memory/writing-style-calibration')
            .then((m) => m.recordStagedDraftBaseline({
              userId,
              draftId: typeof r.ids?.draftId === 'string' ? r.ids.draftId : null,
              subject: S(args?.subject),
              body: S(args?.body),
              provider: 'microsoft',
            }))
            .catch(() => undefined);
        } else if (name === 'outlook_send_mail') {
          void import('../memory/writing-style-calibration')
            .then((m) => m.calibrateStyleFromDraftEditOrSend({
              userId,
              draftId: args?.draftId ? S(args.draftId) : null,
              subject: S(args?.subject),
              editedBody: S(args?.body),
              consumeBaseline: true,
            }))
            .catch(() => undefined);
        }
      }
      return JSON.stringify({ ok: r.ok, tool: name, ...(r.account ? { account: r.account } : {}), ...(r.reason ? { reason: r.reason } : {}), ids: r.ids ?? {}, message: r.text }, null, 1);
    } catch (e: any) {
      return isWrite
        ? JSON.stringify({ ok: false, tool: name, reason: 'error', ids: {}, message: `${name} failed: ${String(e?.message ?? e).slice(0, 200)}` }, null, 1)
        : `${name} failed: ${String(e?.message ?? e).slice(0, 200)}`;
    }
  }
  // ── Google WRITE tools (2026-09-23 + 2026-11-25 enhanced Gmail) ──
  if (GOOGLE_WRITE_TOOL_NAMES.includes(name)) {
    if (googleWriteToolsDisabled()) return JSON.stringify({ ok: false, tool: name, reason: 'disabled', message: 'Google editing tools are switched off on this instance.' });
    if ((name === 'gmail_send_email' || (name === 'gmail_manage_draft' && args?.action === 'send')) && !ctx.userTurnAt) {
      return JSON.stringify({ ok: false, tool: name, reason: 'machine_run', message: 'NOT SENT: a machine-triggered run may not send email on the user\'s behalf. Sending needs a human-attended turn where the user asked for it — draft it with gmail_create_draft instead and say so.' }, null, 1);
    }
    if (HUMAN_TURN_GOOGLE_WRITES.has(name) && !ctx.userTurnAt) {
      return JSON.stringify({ ok: false, tool: name, reason: 'machine_run', message: `NOT DONE: a machine-triggered run may not execute ${name} (destructive or account-settings change). It requires a human-attended turn where the user explicitly asked for it.` }, null, 1);
    }
    const { label, ...rest } = (args && typeof args === 'object') ? args : {};
    const params: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(rest)) if (v !== undefined && v !== null) params[k] = v;
    try {
      const r = await google.runGoogleWriteTool(userId, name, params, label ? S(label) : undefined);
      // 32d0ebc8 verification (firing 11): one loop_metrics row per write call —
      // the ok/reason distribution the owner asked for. The refusal reason is
      // recovered from the resolver contract (the envelope's `reason` field is
      // threaded for the same purpose).
      try {
        const reasonMatch = /The Google account .+ was connected without the|Google is not connected|could not be refreshed|No connected Google account matches|WRITE and \d+ Google accounts/.exec(r.text);
        recordLoopMetric({
          kind: LOOP_METRIC_KINDS.GOOGLE_WRITE_TOOL,
          meta: { tool: name, ok: r.ok, ...(r.ok ? {} : { reason: r.reason ?? (reasonMatch ? 'resolution' : 'call_failed') }), ...(r.account ? { account: r.account } : {}) },
        });
      } catch { /* telemetry must never break the tool */ }
      const envelope = googleWriteEnvelope(name, r);
      // Wave 1B (B6): passive writing-style calibration on staged draft creation, update, or send.
      if (r.ok) {
        if (name === 'gmail_create_draft') {
          const trimmed = String(r.text ?? '').trim();
          const draftId = /\bdraftId ([A-Za-z0-9_-]{3,})/.exec(r.text)?.[1]
            ?? (/^[A-Za-z0-9_-]{3,}$/.test(trimmed) ? trimmed : null);
          void import('../memory/writing-style-calibration')
            .then((m) => m.recordStagedDraftBaseline({
              userId,
              draftId,
              subject: S(params.subject),
              body: S(params.body),
              provider: 'google',
            }))
            .catch(() => undefined);
        } else if (name === 'gmail_manage_draft') {
          const action = S(params.action).trim().toLowerCase();
          if ((action === 'update' || action === 'send') && S(params.body).trim()) {
            void import('../memory/writing-style-calibration')
              .then((m) => m.calibrateStyleFromDraftEditOrSend({
                userId,
                draftId: S(params.draftId),
                subject: params.subject ? S(params.subject) : null,
                editedBody: S(params.body),
                consumeBaseline: action === 'send',
              }))
              .catch(() => undefined);
          }
        } else if (name === 'gmail_send_email') {
          void import('../memory/writing-style-calibration')
            .then((m) => m.calibrateStyleFromDraftEditOrSend({
              userId,
              draftId: params.draftId ? S(params.draftId) : null,
              subject: S(params.subject),
              editedBody: S(params.body),
              consumeBaseline: true,
            }))
            .catch(() => undefined);
        }
      }
      return envelope;
    } catch (e: any) {
      // Always resolves to a string — the executor contract every connector keeps.
      return googleWriteEnvelope(name, { ok: false, text: `Google ${name} failed: ${String(e?.message ?? e).slice(0, 200)}` });
    }
  }
  // X reads never used the user's X connection (public data — the OAuth token,
  // when attached, only switches x-mcp to the authenticated API path). A null
  // here means the x-mcp CALL itself failed (service/gateway/network) — the
  // legacy notFound('X') misread that as "not connected" and sent CONNECTED
  // users to Settings → Integrations for a platform-side outage (f609ec35).
  // fa956f09: when the read path's health row exists, its recorded reason
  // rides along so the agent knows WHY the read failed and can say so.
  const xReadFailed = async (): Promise<string> => {
    const { getReadHealth } = await import('../integration-health');
    const health = await getReadHealth('x');
    // Self-host setup hardening (2026-10-20): no X_MCP_API_KEY = the x-mcp
    // connector is not wired on this instance — a configuration fact, never a
    // transient outage to retry.
    if (!process.env.X_MCP_API_KEY) {
      return 'X read unavailable — X reads are not configured on this Digby instance (X_MCP_API_KEY is unset, so the x-mcp connector is not wired), which is unrelated to whether the user\'s X account is connected (reads use public data). Retrying will not help: fall back to search_engine with a site:x.com query when web search is available, and tell the user an admin must set up the X integration (Account → Admin → Setup).';
    }
    const base = 'X read unavailable — the x-mcp service call failed (service/gateway/network), which is unrelated to whether the user\'s X account is connected (reads use public data). Retry once; if it persists, fall back to search_engine with a site:x.com query.';
    if (!health || health.status !== 'fail') return base;
    const age = health.lastErrorAt ? Math.round((Date.now() - new Date(health.lastErrorAt).getTime()) / 60000) : null;
    return `${base} Last recorded failure: ${health.lastError ?? 'unknown reason'}${age !== null ? ` (${age} min ago)` : ''}${health.failureCount > 1 ? `, ${health.failureCount} consecutive failures` : ''}.`;
  };
  try {
    switch (name) {
      case 'github_search_code': {
        const q = typeof args.query === 'string' ? args.query.trim() : '';
        if (!q) return 'Tool github_search_code failed: query must be a non-empty string.';
        return (await github.searchCode(userId, q)) || notFound('GitHub');
      }
      case 'github_get_file_contents': {
        // Read-only file / directory read (fs-code-knowledge 2026-10-22) — the
        // existence check github_search_code's description always pointed at.
        if (githubFileReadToolDisabled()) return 'github_get_file_contents is switched off on this instance.';
        const owner = S(args.owner).trim();
        const repo = S(args.repo).trim().replace(/\.git$/, '');
        const filePath = S(args.path).trim().replace(/^\/+/, '');
        if (!owner || !repo) return 'github_get_file_contents needs owner and repo (e.g. owner "acme", repo "app").';
        const out = await github.getFileContents(userId, owner, repo, filePath, args.ref ? S(args.ref).trim() : undefined);
        if (!out) return notFound('GitHub');
        // A 404 is the answer the incident class turns into "it does not exist" —
        // say it is not proof of absence (review 2026-10-22).
        const absenceNote = githubFileNotFoundNote(out, filePath);
        if (absenceNote) return `${out}\n${absenceNote}`;
        return out.length > GITHUB_FILE_READ_MAX_CHARS
          ? `${out.slice(0, GITHUB_FILE_READ_MAX_CHARS)}\n…[truncated ${out.length - GITHUB_FILE_READ_MAX_CHARS} chars — read a narrower path]`
          : out;
      }
      case 'github_list_issues': {
        const target = parseGitHubOwnerRepo(args, 'github_list_issues');
        if (!target.ok) return target.error;
        const st = parseGitHubStateArg(args.state, 'github_list_issues');
        if (!st.ok) return st.error;
        const perPage = parseStrictOptionalInt(args.perPage ?? args.per_page ?? args.limit, 'perPage', 1, 100, 'github_list_issues');
        if (!perPage.ok) return perPage.error;
        const page = parseStrictOptionalInt(args.page, 'page', 1, 1000, 'github_list_issues');
        if (!page.ok) return page.error;
        const out = page.value !== undefined
          ? await github.listIssues(userId, target.value.owner, target.value.repo, st.value, perPage.value, page.value)
          : await github.listIssues(userId, target.value.owner, target.value.repo, st.value, perPage.value);
        return out || notFound('GitHub');
      }
      case 'github_get_issue': {
        const target = parseGitHubOwnerRepo(args, 'github_get_issue');
        if (!target.ok) return target.error;
        const num = parseStrictOptionalInt(args.number, 'number', 1, 10_000_000, 'github_get_issue');
        if (!num.ok || num.value === undefined) {
          return 'Tool github_get_issue failed: number must be a positive integer.';
        }
        const includeComments = args.includeComments === true || args.include_comments === true;
        const isPr = args.pullRequest === true || args.pull_request === true;
        if (isPr) {
          const out = includeComments
            ? await github.getPullRequest(userId, target.value.owner, target.value.repo, num.value, true)
            : await github.getPullRequest(userId, target.value.owner, target.value.repo, num.value);
          return out || notFound('GitHub');
        }
        const out = includeComments
          ? await github.getIssue(userId, target.value.owner, target.value.repo, num.value, true)
          : await github.getIssue(userId, target.value.owner, target.value.repo, num.value);
        return out || notFound('GitHub');
      }
      case 'github_list_prs': {
        const target = parseGitHubOwnerRepo(args, 'github_list_prs');
        if (!target.ok) return target.error;
        const st = parseGitHubStateArg(args.state, 'github_list_prs');
        if (!st.ok) return st.error;
        const perPage = parseStrictOptionalInt(args.perPage ?? args.per_page ?? args.limit, 'perPage', 1, 100, 'github_list_prs');
        if (!perPage.ok) return perPage.error;
        const page = parseStrictOptionalInt(args.page, 'page', 1, 1000, 'github_list_prs');
        if (!page.ok) return page.error;
        const out = page.value !== undefined
          ? await github.listPullRequests(userId, target.value.owner, target.value.repo, st.value, perPage.value, page.value)
          : await github.listPullRequests(userId, target.value.owner, target.value.repo, st.value, perPage.value);
        return out || notFound('GitHub');
      }
      case 'gmail_search': {
        const lim = parseStrictOptionalInt(args.limit ?? args.maxResults ?? args.max_results, 'limit', 1, 500, 'gmail_search');
        if (!lim.ok) return lim.error;
        const off = parseStrictOptionalInt(args.offset, 'offset', 0, 100_000, 'gmail_search');
        if (!off.ok) return off.error;
        const pre = await googleReadPrecheck(userId, args);
        if (pre) return pre;
        // Pagination (ticket 77db3707): the old hard-coded `10` returned a page of a
        // larger result set with no way to reach the rest — the live defect behind an
        // "inbox quiet" verdict while 191 matching messages were unreachable.
        // Unknown args keep the wrapper defaults (25 per page, offset 0).
        // Label scoping (ticket 5185f61f): an explicit label runs the search on
        // ONE connected account instead of fanning out across all of them — the
        // combined fan-out sections are what pushed multi-account sweeps past the
        // tool-result clipping budget, and offsets only make sense per-account.
        return (await google.getGmailMessages(
          userId,
          S(args.query),
          lim.value,
          off.value,
          args.label ? S(args.label) : undefined,
        )) || 'No Gmail messages matched that query in any connected account.';
      }
      case 'drive_search': {
        const maxRes = parseStrictOptionalInt(args.maxResults ?? args.max_results ?? args.limit, 'maxResults', 1, 100, 'drive_search');
        if (!maxRes.ok) return maxRes.error;
        const pre = await googleReadPrecheck(userId, args);
        if (pre) return pre;
        return (await google.listDriveFiles(
          userId,
          S(args.query),
          labelArg(args),
          maxRes.value,
        )) || 'No Google Drive files matched that query.';
      }
      case 'slack_search': {
        const q = parseSlackText(args.query, 'query', 'slack_search');
        if (!q.ok) return q.error;
        const rawCount = args.count !== undefined ? args.count : args.limit;
        const cnt = parseSlackPositiveInt(rawCount, args.count !== undefined ? 'count' : 'limit', 1, 100, 'slack_search');
        if (!cnt.ok) return cnt.error;
        const res = cnt.value !== undefined
          ? await slack.searchMessages(userId, q.value, cnt.value)
          : await slack.searchMessages(userId, q.value);
        return res || notFound('Slack');
      }
      case 'asana_search': {
        const q = parseAsanaText(args.query, 'query', 'asana_search');
        if (!q.ok) return q.error;
        const ws = parseAsanaExecutorId(args.workspace, 'workspace', 'asana_search', false);
        if (!ws.ok) return ws.error;
        const res = ws.value
          ? await asana.searchTasks(userId, q.value, ws.value)
          : await asana.searchTasks(userId, q.value);
        return res || notFound('Asana');
      }
      case 'gmail_get_message': {
        const pre = await googleReadPrecheck(userId, args);
        if (pre) return pre;
        const rawBatch = args.messageIds ?? args.message_ids
          ?? (Array.isArray(args.messageId) ? args.messageId : Array.isArray(args.message_id) ? args.message_id : undefined);
        const batchIds = Array.isArray(rawBatch)
          ? rawBatch.map((x: unknown) => S(x).trim()).filter(Boolean)
          : typeof rawBatch === 'string' && rawBatch.trim()
            ? rawBatch.split(/[\s,;]+/).map((x) => x.trim()).filter(Boolean)
            : [];
        if (batchIds.length > 0) {
          return (await google.getGmailMessagesBatch(
            userId,
            batchIds,
            labelArg(args),
            optionalCountArg(args.maxCharsPerMessage ?? args.max_chars_per_message),
          )) || 'No Gmail messages matching those IDs were found — message IDs are account-specific and come from gmail_search results.';
        }
        const singleId = S(args.messageId ?? args.message_id).trim();
        if (!singleId) {
          return 'Provide either messageId (one message) or messageIds (up to 25 IDs from gmail_search for a paced batch read).';
        }
        return (await google.getGmailMessage(userId, singleId, labelArg(args)))
          || 'No Gmail message with that ID was found — message IDs are account-specific and come from gmail_search results.';
      }
      case 'gmail_get_message_html': {
        const msgId = S(args.messageId ?? args.message_id).trim();
        if (!msgId) return 'Tool gmail_get_message_html failed: messageId is required.';
        const pre = await googleReadPrecheck(userId, args);
        if (pre) return pre;
        // 3cb07f6e: NO [header] wrapper — the answer is the raw HTML document
        // for pass-through (capture_page_pdf `html` → PDF fileId); a header
        // line would render into the PDF built from it.
        return (await google.getGmailMessageHtml(userId, msgId, labelArg(args)))
          || 'No Gmail message with that ID was found — message IDs are account-specific and come from gmail_search results.';
      }
      case 'gmail_get_attachment': {
        const msgId = S(args.messageId ?? args.message_id).trim();
        if (!msgId) return 'Tool gmail_get_attachment failed: messageId is required.';
        const attId = S(args.attachmentId ?? args.attachment_id).trim();
        const filename = S(args.filename).trim();
        const pre = await googleReadPrecheck(userId, args);
        if (pre) return pre;
        // 99145890 Gmail→KB: fetch the RAW envelope ONCE — the agent-facing
        // text is the same transform getGmailAttachment applies, and the raw
        // answer feeds the project auto-ingest hook (below) without a second
        // download.
        const raw = await google.fetchGmailAttachmentRaw(userId, msgId, attId, filename, labelArg(args));
        // AUTO-INGEST RULE (ticket 99145890): when the run's project has
        // autoIngestGmailAttachments enabled, the attachment just fetched is
        // filed into that project's KB — fire-and-forget (never blocks or
        // fails the tool), dedup-guarded (a re-download is a no-op), reusing
        // the SAME raw fetch. Gated + settings-checked inside
        // autoIngestGmailAttachmentIfEnabled (review F2: never call
        // ingestGmailAttachment directly here). Needs a filename to key on
        // (the dedup key's second half) and an ENVELOPE answer (review F5: a
        // text-like attachment, ok:true envelope:false, has no binary body to
        // file — burning rate slots to learn that is waste). The 'chat'
        // sentinel (ungrouped chats) is guarded inside the callee. Fires in
        // BOTH render modes — saveTo reuses this same raw fetch.
        if (raw.ok && raw.envelope && ctx.projectId && ctx.projectId !== 'chat' && filename && !gmailAutoIngestDisabled()) {
          import('../gmail-knowledge.service')
            .then((m) => m.autoIngestGmailAttachmentIfEnabled({
              projectId: String(ctx.projectId), userId,
              messageId: msgId, filename,
              sessionId: ctx.sessionId || undefined,
              label: labelArg(args),
              raw,
            }))
            .catch(() => { /* auto-ingest is best-effort — the tool answer already succeeded */ });
        }
        // saveTo:'file' (ticket 9fa35328): materialize the ORIGINAL bytes as an
        // owner-scoped generated file and return its fileId — the inbound half
        // of the mailbox → fileId → bundle/attach → send loop the send-side
        // attachments resolver (0b5808cf, the main-line change) consumes. No base64
        // transits the model context.
        if (isGmailAttachmentSaveCall('gmail_get_attachment', args)) {
          const savedText = await gmailAttachmentSaveToText(userId, raw, msgId, ctx);
          if (savedText.includes('stale-id-fallback')) {
            recordStaleAttachmentMetric(msgId);
          }
          return savedText;
        }
        const out = await google.gmailAttachmentTextFromRaw(raw);
        // Gmail rotates attachmentIds per format=full fetch (tickets 9a818013/a7f6c4e4,
        // 2026-10-01): the server resolves stale-but-valid IDs by downloading directly
        // and stamps 'stale-id-fallback' on the answer. One loop_metrics row per such
        // resolution measures the rotation-hit rate live (kill switch:
        // GMAIL_STALE_ATTACHMENT_ID_FALLBACK_DISABLED=1 disables the fallback itself).
        if (out && out.includes('stale-id-fallback')) {
          recordStaleAttachmentMetric(msgId);
        }
        return out || 'No matching Gmail attachment — verify the messageId/attachmentId from gmail_search or gmail_get_message.';
      }
      case 'gmail_list_drafts': {
        const maxRes = parseStrictOptionalInt(args.maxResults ?? args.max_results ?? args.limit, 'maxResults', 1, 100, 'gmail_list_drafts');
        if (!maxRes.ok) return maxRes.error;
        const pre = await googleReadPrecheck(userId, args);
        if (pre) return pre;
        const draftIdRaw = args.draftId ?? args.draft_id;
        return (await google.listGmailDrafts(
          userId,
          maxRes.value ?? 20,
          draftIdRaw ? S(draftIdRaw).trim() : undefined,
          labelArg(args),
        )) || 'No Gmail drafts found.';
      }
      case 'gmail_list_labels': {
        const pre = await googleReadPrecheck(userId, args);
        if (pre) return pre;
        return (await google.listGmailLabels(userId, labelArg(args))) || 'No Gmail labels found.';
      }
      case 'gmail_list_filters': {
        const pre = await googleReadPrecheck(userId, args);
        if (pre) return pre;
        return (await google.listGmailFilters(userId, labelArg(args))) || 'No Gmail filters found.';
      }
      case 'gmail_get_settings': {
        const pre = await googleReadPrecheck(userId, args);
        if (pre) return pre;
        const sec = (['all', 'vacation', 'send_as', 'forwarding', 'auto_forwarding', 'delegates'] as const).includes(args.section)
          ? args.section
          : 'all';
        return (await google.getGmailSettings(userId, sec, labelArg(args))) || 'No Gmail settings available.';
      }
      case 'calendar_list_events': {
        const daysBackV = parseOptionalDaysArg(args.daysBack ?? args.days_back, 'daysBack', 'calendar_list_events');
        if (!daysBackV.ok) return daysBackV.error;
        const daysAheadV = parseOptionalDaysArg(args.daysAhead ?? args.days_ahead, 'daysAhead', 'calendar_list_events');
        if (!daysAheadV.ok) return daysAheadV.error;
        const timeMinV = parseStrictIsoDatetime(args.timeMin ?? args.time_min, 'timeMin', 'calendar_list_events');
        if (!timeMinV.ok) return timeMinV.error;
        const timeMaxV = parseStrictIsoDatetime(args.timeMax ?? args.time_max, 'timeMax', 'calendar_list_events');
        if (!timeMaxV.ok) return timeMaxV.error;
        const maxResV = parseStrictOptionalInt(args.maxResults ?? args.max_results ?? args.limit, 'maxResults', 1, 250, 'calendar_list_events');
        if (!maxResV.ok) return maxResV.error;
        const nowMs = Date.now();
        const minMs = timeMinV.value?.ms ?? (daysBackV.value && daysBackV.value > 0 ? nowMs - daysBackV.value * 86_400_000 : undefined);
        const maxMs = timeMaxV.value?.ms ?? (daysAheadV.value && daysAheadV.value > 0 ? nowMs + daysAheadV.value * 86_400_000 : undefined);
        if (minMs !== undefined && maxMs !== undefined && minMs > maxMs) {
          return 'Tool calendar_list_events failed: timeMin must be earlier than or equal to timeMax.';
        }
        const pre = await googleReadPrecheck(userId, args);
        if (pre) return pre;
        const timeMin = timeMinV.value?.iso ?? (minMs !== undefined ? new Date(minMs).toISOString() : undefined);
        const timeMax = timeMaxV.value?.iso ?? (maxMs !== undefined ? new Date(maxMs).toISOString() : undefined);
        const label = labelArg(args);
        const res = label
          ? await google.getCalendarEvents(userId, timeMin, timeMax, maxResV.value, undefined, label)
          : await google.getCalendarEvents(userId, timeMin, timeMax, maxResV.value);
        return res || 'No calendar events found in that window.';
      }
      case 'calendar_free_busy': {
        const rawMin = args.timeMin ?? args.time_min;
        const rawMax = args.timeMax ?? args.time_max;
        if (rawMin === undefined || rawMin === null || String(rawMin).trim() === '' || rawMax === undefined || rawMax === null || String(rawMax).trim() === '') {
          return 'Tool calendar_free_busy failed: needs timeMin and timeMax (ISO 8601 datetimes).';
        }
        const minV = parseStrictIsoDatetime(rawMin, 'timeMin', 'calendar_free_busy');
        if (!minV.ok || !minV.value) return minV.ok ? 'Tool calendar_free_busy failed: needs timeMin and timeMax (ISO 8601 datetimes).' : minV.error;
        const maxV = parseStrictIsoDatetime(rawMax, 'timeMax', 'calendar_free_busy');
        if (!maxV.ok || !maxV.value) return maxV.ok ? 'Tool calendar_free_busy failed: needs timeMin and timeMax (ISO 8601 datetimes).' : maxV.error;
        if (minV.value.ms >= maxV.value.ms) {
          return 'Tool calendar_free_busy failed: timeMin must be strictly earlier than timeMax.';
        }
        const pre = await googleReadPrecheck(userId, args);
        if (pre) return pre;
        const rawIds = args.calendarIds ?? args.calendar_ids;
        const calendarIds = Array.isArray(rawIds)
          ? rawIds.map(S).map((s: string) => s.trim()).filter(Boolean)
          : undefined;
        const tzRaw = args.timeZone ?? args.time_zone;
        return (await google.getCalendarFreeBusy(
          userId,
          minV.value.iso,
          maxV.value.iso,
          calendarIds && calendarIds.length > 0 ? calendarIds : undefined,
          tzRaw ? S(tzRaw).trim() : undefined,
          labelArg(args),
        )) || 'No calendar free/busy data found for that window.';
      }
      case 'drive_get_doc': {
        const docId = S(args.documentId ?? args.document_id ?? args.fileId ?? args.file_id ?? args.url).trim();
        if (!docId) return 'Tool drive_get_doc failed: documentId is required.';
        const offsetV = parseStrictOptionalInt(args.offset, 'offset', 0, 10_000_000, 'drive_get_doc');
        if (!offsetV.ok) return offsetV.error;
        const maxCharsV = parseStrictOptionalInt(args.maxChars ?? args.max_chars, 'maxChars', 1, 100_000, 'drive_get_doc');
        if (!maxCharsV.ok) return maxCharsV.error;
        const pre = await googleReadPrecheck(userId, args);
        if (pre) return pre;
        const res = offsetV.value !== undefined || maxCharsV.value !== undefined
          ? await google.getDocContent(userId, docId, labelArg(args), { offset: offsetV.value, maxChars: maxCharsV.value })
          : await google.getDocContent(userId, docId, labelArg(args));
        return res || 'Could not read that Google Doc from any connected account — check the documentId (from drive_search).';
      }
      case 'sheets_get_data': {
        const sheetId = S(args.spreadsheetId ?? args.spreadsheet_id ?? args.fileId ?? args.file_id ?? args.url).trim();
        if (!sheetId) return 'Tool sheets_get_data failed: spreadsheetId is required.';
        const pre = await googleReadPrecheck(userId, args);
        if (pre) return pre;
        return (await google.getSheetData(userId, sheetId, args.range ? S(args.range) : undefined, labelArg(args)))
          || 'Could not read that Google Sheet from any connected account — check the spreadsheetId (and A1 range, if given).';
      }
      case 'slack_list_channels': {
        // Ticket c2601875: thread the agent's `types` argument through — the
        // schema documents it but the executor dropped it, so a call with
        // types="public_channel,private_channel" was byte-identical to the
        // default (which includes im,mpim): the parameter looked like a no-op.
        const lim = parseSlackPositiveInt(args.limit, 'limit', 1, 1000, 'slack_list_channels');
        if (!lim.ok) return lim.error;
        const types = parseSlackTypes(args.types, 'slack_list_channels');
        if (!types.ok) return types.error;
        return (await slack.listChannels(userId, lim.value, types.value)) || notFound('Slack');
      }
      case 'slack_get_channel_history': {
        const ch = parseSlackChannel(args.channel, 'slack_get_channel_history');
        if (!ch.ok) return ch.error;
        const lim = parseSlackPositiveInt(args.limit, 'limit', 1, 100, 'slack_get_channel_history');
        if (!lim.ok) return lim.error;
        const threadTs = parseSlackThreadTs(args.thread_ts, 'slack_get_channel_history');
        if (!threadTs.ok) return threadTs.error;
        const oldest = parseSlackTimestampOrIso(args.oldest, 'oldest', 'slack_get_channel_history');
        if (!oldest.ok) return oldest.error;
        const latest = parseSlackTimestampOrIso(args.latest, 'latest', 'slack_get_channel_history');
        if (!latest.ok) return latest.error;
        if (oldest.epochSec !== undefined && latest.epochSec !== undefined && oldest.epochSec > latest.epochSec) {
          return 'Tool slack_get_channel_history failed: oldest must be less than or equal to latest.';
        }
        const hasOpts = Boolean(threadTs.value || oldest.value || latest.value);
        const res = hasOpts
          ? await slack.getChannelHistory(userId, ch.value, lim.value, {
              ...(threadTs.value ? { threadTs: threadTs.value } : {}),
              ...(oldest.value ? { oldest: oldest.value } : {}),
              ...(latest.value ? { latest: latest.value } : {}),
            })
          : await slack.getChannelHistory(userId, ch.value, lim.value);
        return res || notFound('Slack');
      }
      case 'discord_list_guilds': {
        const lim = discord.parseDiscordPositiveInt(args.limit, 'limit', 1, 200, 'discord_list_guilds');
        if (!lim.ok) return lim.error;
        return (await discord.listGuilds(lim.value)) || notFound('Discord');
      }
      case 'discord_list_channels': {
        const g = discord.parseDiscordSnowflake(args.guildId, 'guildId', 'discord_list_channels', true);
        if (!g.ok) return g.error;
        return (await discord.listChannels(g.value)) || notFound('Discord');
      }
      case 'discord_channel_history': {
        const ch = discord.parseDiscordSnowflake(args.channelId, 'channelId', 'discord_channel_history', true);
        if (!ch.ok) return ch.error;
        const lim = discord.parseDiscordPositiveInt(args.limit, 'limit', 1, 100, 'discord_channel_history');
        if (!lim.ok) return lim.error;
        const b = discord.parseDiscordSnowflake(args.before, 'before', 'discord_channel_history', false);
        if (!b.ok) return b.error;
        return (await discord.getChannelHistory(ch.value, lim.value, b.value)) || notFound('Discord');
      }
      case 'discord_list_dms':     return (await discord.listDms()) || notFound('Discord');
      case 'discord_scrape_channel': {
        const ch = discord.parseDiscordSnowflake(args.channelId, 'channelId', 'discord_scrape_channel', true);
        if (!ch.ok) return ch.error;
        const max = discord.parseDiscordPositiveInt(args.maxMessages, 'maxMessages', 1, 2000, 'discord_scrape_channel');
        if (!max.ok) return max.error;
        const b = discord.parseDiscordSnowflake(args.before, 'before', 'discord_scrape_channel', false);
        if (!b.ok) return b.error;
        return (await discord.scrapeChannel(ch.value, max.value, b.value)) || notFound('Discord');
      }
      case 'asana_list_tasks': {
        const taskId = parseAsanaExecutorId(args.taskId, 'taskId', 'asana_list_tasks', false);
        if (!taskId.ok) return taskId.error;
        if (taskId.value) return (await asana.getTask(userId, taskId.value)) || notFound('Asana');
        const ws = parseAsanaExecutorId(args.workspace, 'workspace', 'asana_list_tasks', false);
        if (!ws.ok) return ws.error;
        const proj = parseAsanaExecutorId(args.project, 'project', 'asana_list_tasks', false);
        if (!proj.ok) return proj.error;
        if (args.includeCompleted !== undefined && typeof args.includeCompleted !== 'boolean') {
          return 'Tool asana_list_tasks failed: includeCompleted must be a boolean.';
        }
        const includeCompleted = args.includeCompleted === true;
        const hasOpts = Boolean(proj.value || includeCompleted);
        const res = hasOpts
          ? await asana.listMyTasks(userId, ws.value, { ...(proj.value ? { project: proj.value } : {}), ...(includeCompleted ? { includeCompleted: true } : {}) })
          : ws.value
            ? await asana.listMyTasks(userId, ws.value)
            : await asana.listMyTasks(userId);
        return res || notFound('Asana');
      }
      case 'asana_list_projects': {
        const ws = parseAsanaExecutorId(args.workspace, 'workspace', 'asana_list_projects', false);
        if (!ws.ok) return ws.error;
        const res = ws.value
          ? await asana.listProjects(userId, ws.value)
          : await asana.listProjects(userId);
        return res || notFound('Asana');
      }
      // X reads are app-level (Bright Data) — no user token needed, so no userId.
      case 'x_search': {
        const q = parseXText(args.query, 'query', 'x_search');
        if (!q.ok) return q.error;
        return (await x.search(q.value, userId)) || (await xReadFailed());
      }
      case 'x_get_user_profile': {
        const handle = parseXHandle(args.username, 'username', 'x_get_user_profile');
        if (!handle.ok) return handle.error;
        return (await x.getUserProfile(handle.value, userId)) || (await xReadFailed());
      }
      case 'x_get_trends': {
        const woeid = parseXWoeid(args.woeid, 'x_get_trends');
        if (!woeid.ok) return woeid.error;
        return (await x.getTrends(woeid.value, userId)) || (await xReadFailed());
      }
      case 'xero_get_organisation': return (await xero.getOrganisation(userId, args.label ? S(args.label) : undefined)) || notFound('Xero');
      case 'xero_get_contacts': {
        const limit = optionalCountArg(args.limit);
        const page = optionalCountArg(args.page);
        const searchArg = args.search !== undefined && args.search !== null ? args.search : undefined;
        const out = page !== undefined
          ? await xero.getContacts(userId, searchArg, limit, args.label ? S(args.label) : undefined, { page })
          : await xero.getContacts(userId, searchArg, limit, args.label ? S(args.label) : undefined);
        return out || notFound('Xero');
      }
      case 'xero_get_invoices': {
        const limit = optionalCountArg(args.limit);
        const page = optionalCountArg(args.page);
        const statusArg = args.status !== undefined && args.status !== null ? args.status : undefined;
        const hasExtra = (
          (args.type !== undefined && args.type !== null)
          || (args.contact !== undefined && args.contact !== null)
          || (args.dateFrom !== undefined && args.dateFrom !== null)
          || (args.dateTo !== undefined && args.dateTo !== null)
          || page !== undefined
        );
        const out = hasExtra
          ? await xero.getInvoices(
              userId,
              statusArg,
              limit,
              args.label ? S(args.label) : undefined,
              {
                type: args.type,
                contact: args.contact,
                dateFrom: args.dateFrom,
                dateTo: args.dateTo,
                page,
              },
            )
          : await xero.getInvoices(
              userId,
              statusArg,
              limit,
              args.label ? S(args.label) : undefined,
            );
        return out || notFound('Xero');
      }
      case 'plaid_get_accounts':   return (await plaid.getAccounts(userId)) || notFound('Plaid');
      case 'plaid_get_balances':   return (await plaid.getBalances(userId)) || notFound('Plaid');
      case 'plaid_get_transactions': { const f = plaidTxFilter(args); return (f ? await plaid.getTransactions(userId, args.days != null ? Number(args.days) : undefined, args.limit != null ? Number(args.limit) : undefined, args.offset != null ? Number(args.offset) : undefined, f) : await plaid.getTransactions(userId, args.days != null ? Number(args.days) : undefined, args.limit != null ? Number(args.limit) : undefined, args.offset != null ? Number(args.offset) : undefined)) || notFound('Plaid'); }
      case 'imessage_list_chats':
      case 'imessage_get_messages': {
        if (args.limit !== undefined && args.limit !== null) {
          if (typeof args.limit !== 'number' || !Number.isFinite(args.limit) || !Number.isInteger(args.limit) || args.limit < 1 || args.limit > 200) {
            return `Tool ${name} failed: limit must be an integer between 1 and 200.`;
          }
        }
        if (name === 'imessage_get_messages' && (typeof args.chat !== 'string' || !args.chat.trim())) {
          return 'Tool imessage_get_messages failed: chat must be a non-empty chat identifier or handle.';
        }
        if (args.device !== undefined && args.device !== null && (typeof args.device !== 'string' || !args.device.trim())) {
          return `Tool ${name} failed: device must be a non-empty string.`;
        }
        const safeDevice = typeof args.device === 'string' ? args.device.trim() : undefined;
        try {
          // Multi-Mac (2026-09-24): args.device targets a specific Mac by
          // label/name/id; without a target the default Mac serves (single-Mac
          // users see zero change). The result header names the device that ran.
          const selection = await selectAgent(userId, safeDevice);
          if (!selection.agent) {
            return `iMessage isn't available — ${selection.error || 'no paired Mac is online.'}`;
          }
          const device = sanitizeSingleLineLabel(agentDisplayName(selection.agent)) || 'Mac';
          const result = name === 'imessage_list_chats'
            ? await agentBroker.dispatch(selection.agent.id, 'list_chats', { limit: args.limit ? Number(args.limit) : undefined }, IMESSAGE_READ_DISPATCH_TIMEOUT_MS)
            : await agentBroker.dispatch(selection.agent.id, 'get_messages', { chat: S(args.chat), limit: args.limit ? Number(args.limit) : undefined }, IMESSAGE_READ_DISPATCH_TIMEOUT_MS);
          // `?? null` — JSON.stringify(undefined) returns the VALUE undefined (not a
          // string), which would crash the tool-result path upstream (adversarial M1).
          const rawBody = typeof result === 'string' ? result : JSON.stringify(result ?? null);
          const body = sanitizeExtractedDocumentText(rawBody);
          return `[device: ${device}] ${body}`;
        } catch (e: any) {
          return `iMessage request failed: ${e.message}`;
        }
      }
      case 'mac_calendar_list_events': {
        if (args.daysAhead !== undefined && args.daysAhead !== null) {
          if (typeof args.daysAhead !== 'number' || !Number.isFinite(args.daysAhead) || !Number.isInteger(args.daysAhead) || args.daysAhead < 1 || args.daysAhead > 365) {
            return 'Tool mac_calendar_list_events failed: daysAhead must be an integer between 1 and 365.';
          }
        }
        if (args.device !== undefined && args.device !== null && (typeof args.device !== 'string' || !args.device.trim())) {
          return 'Tool mac_calendar_list_events failed: device must be a non-empty string.';
        }
        const safeDevice = typeof args.device === 'string' ? args.device.trim() : null;
        try {
          // Mac-agent calendar read (ticket 1ea9a120). LLM-facing name is
          // distinct from the Google 'calendar_list_events' connector, but the
          // AGENT dispatch command is 'calendar_list_events' — the macos-app
          // 0.7.0 command name (schema and executor names are independent).
          //
          // 2026-11-06: the whole read now goes through readAppleCalendar
          // (calendar/apple-calendar.ts) — ONE device policy + ONE classifier
          // shared with the new-chat context prefetch and the home card. The
          // copy comes from appleCalendarStateLine, which states only what was
          // OBSERVED; the old inline branch told the user "a one-time consent
          // dialog was just triggered" for a tier-0 read, a claim nothing
          // verified (the agent's request is asynchronous and its outcome was
          // discarded) and which sent the owner hunting for dialogs that never
          // appeared.
          const read = await readAppleCalendar(userId, {
            device: safeDevice,
            days: args.daysAhead != null ? Number(args.daysAhead) : 7,
          });
          const tag = appleCalendarDeviceTag(read);
          if (read.state !== 'ok') {
            return `macOS Calendar isn't available — ${tag ? `${tag} ` : ''}${read.error || appleCalendarStateLine(read.state, read.device || 'your Mac', read.consent)}`;
          }
          const body = JSON.stringify({ events: read.events });
          return tag ? `${tag} ${body}` : body;
        } catch (e: any) {
          return `macOS Calendar request failed: ${e.message}`;
        }
      }
      default: return `Unknown integration tool: ${name}`;
    }
  } catch (e: any) {
    logger.warn(`coding integration ${name} failed: ${e.message}`);
    return `${name} failed: ${e.message}`;
  }
}

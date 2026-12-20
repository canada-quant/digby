/**
 * G09 — Specific Approval Cards & Clickable External Receipts.
 *
 * Pure leaf module (imports only pure zero-dep leaves: `secret-scan` and
 * `action-categories`, so any jest graph or dispatch seam can import it
 * without touching config/env, Prisma, or Redis).
 *
 * Two entry points:
 *  1. `buildApprovalPreview(tool, args)` — produces a structured, sanitized,
 *     length-bounded preview (`who`, `where`, `whatChanges`, `amount`,
 *     `reversible`) for confirmation cards across every external & internal
 *     write tool family. Never leaks raw tokens, passwords, or secret args.
 *  2. `extractExternalReceipt(tool, output)` — extracts a clickable HTTPS
 *     receipt URL and/or external record ID from the tool's execution output
 *     after the owner approves the action. Returns `null` on failures, staged
 *     envelopes, or internal platform tools with no external URL.
 */

import { redactInboundSecrets } from '../../digby/platform/secret-scan';
import { categorizeTool, isUserMcpName } from './action-categories';

export interface ApprovalPreview {
  who?: string;
  where: string;
  whatChanges: string;
  amount?: string;
  reversible: boolean;
}

export interface ExternalReceiptVerification {
  status: 'verified' | 'mismatch' | 'unverifiable';
  summary: string;
  mismatches?: string[];
  checkedAt: string;
}

export interface ExternalReceipt {
  url?: string;
  recordId?: string;
  label: string;
  /** Optional live post-write read-back audit verdict (G09). */
  verification?: ExternalReceiptVerification;
}

// ── Bounds & sanitization ────────────────────────────────────────────────────

const MAX_WHO = 140;
const MAX_WHERE = 120;
const MAX_WHAT = 220;
const MAX_AMOUNT = 64;
const MAX_RECORD_ID = 120;
const MAX_URL = 512;

const SENSITIVE_KEY_RE = /(?:password|passwd|passphrase|secret|token|api[-_]?key|apikey|auth(?:orization)?|cookie|credential|private[-_]?key|client[-_]?secret|access[-_]?key|session[-_]?id|bearer|cvv|cvc|card[-_]?number|ssn|sin|pin)/i;
const SENSITIVE_QUERY_PARAM_RE = /^(?:token|access_token|id_token|refresh_token|api_key|apikey|key|secret|auth|authorization|password|passwd|pwd|sig|signature|session|session_id|jwt|bearer|client_secret)$/i;
const BEARER_RE = /\b(Bearer|Basic|Token)\s+[A-Za-z0-9._~+/=-]{6,}/gi;
const JWT_RE = /\beyJ[A-Za-z0-9_-]{8,}\.eyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\b/g;
const URL_CREDS_RE = /(https?:\/\/)([^/\s@:]+):([^/\s@]+)@/gi;
const URL_SECRET_QUERY_RE = /([?&])(token|access_token|id_token|refresh_token|api_key|apikey|key|secret|auth|password|passwd|pwd|client_secret|bearer|jwt)=([^&#\s]+)/gi;
const GENERIC_SK_RE = /\b(?:sk|rk|pk)_(?:live|test)_[A-Za-z0-9_-]{8,}\b/g;
const GENERIC_PREFIX_TOKEN_RE = /\b(?:ghp|gho|ghu|ghs|ghr|glpat|xox[abprs]|dgt|pat)_[A-Za-z0-9_-]{6,}\b/gi;
const XOX_HYPHEN_RE = /\bxox[abprs]-[A-Za-z0-9-]{8,}\b/gi;

function rawStr(v: unknown): string {
  if (v == null) return '';
  if (typeof v === 'string') return v;
  if (typeof v === 'number' || typeof v === 'boolean') return String(v);
  return '';
}

function scrubCredentials(text: string): string {
  let out = String(text ?? '');
  if (!out) return '';
  out = out.replace(URL_CREDS_RE, '$1[REDACTED]@');
  out = out.replace(URL_SECRET_QUERY_RE, '$1$2=[REDACTED]');
  out = out.replace(BEARER_RE, '$1 [REDACTED]');
  out = out.replace(JWT_RE, '[REDACTED]');
  out = out.replace(GENERIC_SK_RE, '[REDACTED]');
  out = out.replace(GENERIC_PREFIX_TOKEN_RE, '[REDACTED]');
  out = out.replace(XOX_HYPHEN_RE, '[REDACTED]');
  out = redactInboundSecrets(out);
  return out;
}

function clipClean(text: string, maxLen: number): string {
  const normalized = scrubCredentials(text).replace(/\s+/g, ' ').trim();
  if (!normalized) return '';
  if (normalized.length <= maxLen) return normalized;
  return `${normalized.slice(0, Math.max(1, maxLen - 1)).trimEnd()}…`;
}

function sanitizeArgValue(key: string, val: unknown): string {
  if (SENSITIVE_KEY_RE.test(key)) return '[REDACTED]';
  if (val == null) return '';
  if (typeof val === 'string') return scrubCredentials(val);
  if (typeof val === 'number' || typeof val === 'boolean') return String(val);
  if (Array.isArray(val)) {
    const items = val
      .slice(0, 5)
      .map((item) => (typeof item === 'object' && item !== null ? summarizeSafeObject(item as Record<string, unknown>, 60) : sanitizeArgValue(key, item)))
      .filter(Boolean);
    const suffix = val.length > 5 ? `, +${val.length - 5} more` : '';
    return items.join(', ') + suffix;
  }
  if (typeof val === 'object') {
    return summarizeSafeObject(val as Record<string, unknown>, 100);
  }
  return '';
}

function summarizeSafeObject(obj: Record<string, unknown>, maxLen: number): string {
  const parts: string[] = [];
  for (const [k, v] of Object.entries(obj)) {
    if (k === 'confirmationId' || v === undefined || v === null || v === '') continue;
    const rendered = SENSITIVE_KEY_RE.test(k) ? '[REDACTED]' : clipClean(sanitizeArgValue(k, v), 60);
    if (rendered) parts.push(`${k}: ${rendered}`);
    if (parts.length >= 6) break;
  }
  return clipClean(parts.join(', '), maxLen);
}

function formatList(val: unknown, maxItems = 3): string {
  const rawList: string[] = Array.isArray(val)
    ? val.map(rawStr)
    : rawStr(val).split(/[,;]+/);
  const items = rawList
    .map((s) => clipClean(s, 64))
    .filter(Boolean);
  if (!items.length) return '';
  if (items.length <= maxItems) return items.join(', ');
  return `${items.slice(0, maxItems).join(', ')} (+${items.length - maxItems} more)`;
}

function formatRecipients(a: Record<string, unknown>): string | undefined {
  const primary = formatList(a.to ?? a.recipient ?? a.recipients ?? a.attendees, 3);
  const ccList = formatList(a.cc, 2);
  const bccList = formatList(a.bcc, 2);
  const extras: string[] = [];
  if (ccList) extras.push(`cc ${ccList}`);
  if (bccList) extras.push(`bcc ${bccList}`);
  const combined = primary
    ? (extras.length ? `${primary} (${extras.join(', ')})` : primary)
    : extras.join(', ');
  const out = clipClean(combined, MAX_WHO);
  return out || undefined;
}

function extractAmount(a: Record<string, unknown>): string | undefined {
  const currency = clipClean(rawStr(a.currency ?? a.currencyCode ?? a.currency_code ?? a.isoCurrencyCode), 12).toUpperCase();
  const centsVal = a.amount_cents ?? a.amountCents ?? a.total_cents ?? a.totalCents;
  if (typeof centsVal === 'number' && Number.isFinite(centsVal)) {
    const major = (centsVal / 100).toFixed(2);
    return clipClean(currency ? `${major} ${currency}` : `$${major}`, MAX_AMOUNT) || undefined;
  }
  const directKeys = ['amount', 'total', 'price', 'cost', 'charge', 'subtotal', 'budget', 'paymentAmount', 'transferAmount', 'amount_usd', 'amountUsd'];
  for (const key of directKeys) {
    const v = a[key];
    if (v === undefined || v === null || v === '') continue;
    if (typeof v === 'number' && Number.isFinite(v)) {
      const unit = key.toLowerCase().includes('usd') ? 'USD' : currency;
      const formatted = Number.isInteger(v) ? String(v) : v.toFixed(2);
      return clipClean(unit ? `${formatted} ${unit}` : `$${formatted}`, MAX_AMOUNT) || undefined;
    }
    if (typeof v === 'string' && v.trim()) {
      const clean = clipClean(v, MAX_AMOUNT);
      if (!clean) continue;
      if (currency && !clean.toUpperCase().includes(currency)) {
        return clipClean(`${clean} ${currency}`, MAX_AMOUNT) || undefined;
      }
      return clean;
    }
  }
  // Check nested `fields` / `formData` / `payload` objects (e.g. browser form submits / payment MCPs)
  for (const nestedKey of ['fields', 'formData', 'data', 'payment']) {
    const nested = a[nestedKey];
    if (nested && typeof nested === 'object' && !Array.isArray(nested)) {
      const found = extractAmount(nested as Record<string, unknown>);
      if (found) return found;
    }
  }
  return undefined;
}

function safeHostLabel(rawUrl: unknown): string {
  const s = rawStr(rawUrl).trim();
  if (!s) return '';
  try {
    const u = new URL(s.includes('://') ? s : `https://${s}`);
    return clipClean(u.hostname, 80);
  } catch {
    return clipClean(s.split(/[/?#]/)[0] ?? '', 80);
  }
}

function accountSuffix(a: Record<string, unknown>): string {
  const label = clipClean(rawStr(a.label), 40);
  return label ? ` (${label})` : '';
}

function humanizeToken(s: string): string {
  return s.replace(/[_-]+/g, ' ').replace(/\s+/g, ' ').trim();
}

function titleCase(s: string): string {
  return s.replace(/\b[a-z]/g, (ch) => ch.toUpperCase());
}

const IRREVERSIBLE_TAIL_RE = /(?:^|_)(?:delete|deletes|destroy|drop|purge|erase|wipe|truncate|remove|send|post|publish|submit|pay|payment|charge|transfer|refund|purchase|buy|checkout|order|place_order|call|dial|broadcast|blast)(?:_|$)/i;

// ── Public API: buildApprovalPreview ─────────────────────────────────────────

/**
 * Build a structured, sanitized, length-bounded approval preview for any tool
 * call. Pure and safe on untrusted or malformed args — never throws and never
 * leaks raw credentials or tokens.
 */
export function buildApprovalPreview(
  tool: string,
  args: Record<string, unknown> = {},
): ApprovalPreview {
  const t = String(tool ?? '').trim();
  const a: Record<string, unknown> = args && typeof args === 'object' && !Array.isArray(args) ? args : {};
  const amount = extractAmount(a);

  const mk = (p: ApprovalPreview): ApprovalPreview => {
    const out: ApprovalPreview = {
      where: clipClean(p.where, MAX_WHERE) || 'External service',
      whatChanges: clipClean(p.whatChanges, MAX_WHAT) || `Run ${clipClean(t, 60) || 'action'}`,
      reversible: Boolean(p.reversible),
    };
    const cleanWho = p.who ? clipClean(p.who, MAX_WHO) : '';
    if (cleanWho) out.who = cleanWho;
    const cleanAmt = (p.amount ?? amount) ? clipClean(p.amount ?? amount ?? '', MAX_AMOUNT) : '';
    if (cleanAmt) out.amount = cleanAmt;
    return out;
  };

  // ── Gmail & Digby Email ──────────────────────────────────────────────────
  if (t === 'gmail_send_email' || t === 'send_email_as_digby') {
    const subj = clipClean(rawStr(a.subject), 80);
    const body = clipClean(rawStr(a.body ?? a.text), 110);
    const attCount = Array.isArray(a.attachments) ? a.attachments.length : 0;
    const attNote = attCount > 0 ? ` (${attCount} attachment${attCount === 1 ? '' : 's'})` : '';
    const detail = [subj ? `"${subj}"` : '', body ? `— ${body}` : ''].filter(Boolean).join(' ');
    return mk({
      who: formatRecipients(a),
      where: t === 'send_email_as_digby' ? 'Digby Email' : `Gmail${accountSuffix(a)}`,
      whatChanges: `Send email${detail ? ` ${detail}` : ''}${attNote}`,
      reversible: false,
    });
  }

  if (t === 'gmail_create_draft') {
    const subj = clipClean(rawStr(a.subject), 80);
    const body = clipClean(rawStr(a.body ?? a.text), 100);
    const detail = [subj ? `"${subj}"` : '', body ? `— ${body}` : ''].filter(Boolean).join(' ');
    return mk({
      who: formatRecipients(a),
      where: `Gmail Drafts${accountSuffix(a)}`,
      whatChanges: `Save draft${detail ? ` ${detail}` : ''}`,
      reversible: true,
    });
  }

  if (t === 'gmail_manage_draft') {
    const action = rawStr(a.action).toLowerCase() || 'update';
    const draftId = clipClean(rawStr(a.draftId), 40);
    const subj = clipClean(rawStr(a.subject), 70);
    if (action === 'send') {
      return mk({
        who: formatRecipients(a),
        where: `Gmail${accountSuffix(a)}`,
        whatChanges: `Send draft ${draftId}${subj ? ` "${subj}"` : ''}`,
        reversible: false,
      });
    }
    if (action === 'delete') {
      return mk({
        where: `Gmail Drafts${accountSuffix(a)}`,
        whatChanges: `Delete draft ${draftId}`,
        reversible: false,
      });
    }
    return mk({
      who: formatRecipients(a),
      where: `Gmail Drafts${accountSuffix(a)}`,
      whatChanges: `Update draft ${draftId}${subj ? ` "${subj}"` : ''}`,
      reversible: true,
    });
  }

  if (t === 'gmail_delete_message') {
    return mk({
      where: `Gmail${accountSuffix(a)}`,
      whatChanges: `Permanently delete message ${clipClean(rawStr(a.messageId), 48)}`,
      reversible: false,
    });
  }

  if (t === 'gmail_trash_message') {
    const untrash = a.untrash === true;
    return mk({
      where: `Gmail${accountSuffix(a)}`,
      whatChanges: `${untrash ? 'Restore from Trash' : 'Move to Trash'}: message ${clipClean(rawStr(a.messageId), 48)}`,
      reversible: true,
    });
  }

  if (t === 'gmail_modify_labels') {
    const action = rawStr(a.action).toLowerCase();
    if (action === 'delete_label') {
      return mk({
        where: `Gmail${accountSuffix(a)}`,
        whatChanges: `Delete label ${clipClean(rawStr(a.labelId), 48)}`,
        reversible: false,
      });
    }
    if (action === 'create_label') {
      return mk({
        where: `Gmail${accountSuffix(a)}`,
        whatChanges: `Create label "${clipClean(rawStr(a.name), 60)}"`,
        reversible: true,
      });
    }
    const added = formatList(a.addLabelIds, 3);
    const removed = formatList(a.removeLabelIds, 3);
    const ops = [added ? `+${added}` : '', removed ? `-${removed}` : ''].filter(Boolean).join(', ');
    return mk({
      where: `Gmail${accountSuffix(a)}`,
      whatChanges: `Update labels on message ${clipClean(rawStr(a.messageId), 40)}${ops ? ` (${ops})` : ''}`,
      reversible: true,
    });
  }

  if (t === 'gmail_insert_message') {
    const subj = clipClean(rawStr(a.subject), 80);
    return mk({
      who: formatRecipients(a),
      where: `Gmail${accountSuffix(a)}`,
      whatChanges: `Insert message${subj ? ` "${subj}"` : ''} into mailbox`,
      reversible: true,
    });
  }

  if (t === 'gmail_manage_filter' || t === 'gmail_update_vacation' || t === 'gmail_manage_sharing_settings') {
    const who = clipClean(rawStr(a.forward ?? a.forwardingEmail ?? a.delegateEmail ?? a.sendAsEmail), MAX_WHO) || undefined;
    const action = rawStr(a.action).toLowerCase();
    let whatChanges = `Update Gmail settings`;
    if (t === 'gmail_manage_filter') {
      whatChanges = action === 'delete'
        ? `Delete Gmail filter ${clipClean(rawStr(a.filterId), 48)}`
        : `Create Gmail filter${a.from ? ` from ${clipClean(rawStr(a.from), 50)}` : ''}${a.forward ? ` → forward to ${clipClean(rawStr(a.forward), 50)}` : ''}`;
    } else if (t === 'gmail_update_vacation') {
      whatChanges = `${a.enableAutoReply ? 'Enable' : 'Disable'} vacation responder${a.responseSubject ? ` "${clipClean(rawStr(a.responseSubject), 60)}"` : ''}`;
    } else {
      whatChanges = `${titleCase(action || 'update')} Gmail ${humanizeToken(rawStr(a.resource) || 'sharing setting')}${who ? ` (${who})` : ''}`;
    }
    return mk({
      who,
      where: `Gmail Settings${accountSuffix(a)}`,
      whatChanges,
      reversible: action !== 'delete',
    });
  }

  // ── Outlook Mail ─────────────────────────────────────────────────────────
  if (t === 'outlook_send_mail' || t === 'outlook_create_draft' || t === 'outlook_reply' || t === 'outlook_delete_mail' || t === 'outlook_delete_message') {
    if (t === 'outlook_delete_mail' || t === 'outlook_delete_message') {
      return mk({
        where: 'Outlook',
        whatChanges: `Delete email ${clipClean(rawStr(a.messageId ?? a.id), 48)}`,
        reversible: false,
      });
    }
    if (t === 'outlook_reply') {
      const body = clipClean(rawStr(a.body ?? a.text), 110);
      return mk({
        who: a.replyAll === true ? 'All participants on thread' : formatRecipients(a),
        where: 'Outlook',
        whatChanges: `Reply${a.replyAll === true ? ' to all' : ''} on message ${clipClean(rawStr(a.messageId), 40)}${body ? ` — ${body}` : ''}`,
        reversible: false,
      });
    }
    const isDraft = t === 'outlook_create_draft';
    const subj = clipClean(rawStr(a.subject), 80);
    const body = clipClean(rawStr(a.body ?? a.text), 100);
    const detail = [subj ? `"${subj}"` : '', body ? `— ${body}` : ''].filter(Boolean).join(' ');
    return mk({
      who: formatRecipients(a),
      where: isDraft ? 'Outlook Drafts' : 'Outlook',
      whatChanges: `${isDraft ? 'Save draft' : 'Send email'}${detail ? ` ${detail}` : ''}`,
      reversible: isDraft,
    });
  }

  // ── Calendar (Google Calendar & Outlook Calendar — create/update/delete/RSVP) ─
  if (
    t === 'calendar_create_event' ||
    t === 'calendar_update_event' ||
    t === 'calendar_delete_event' ||
    t === 'calendar_rsvp_event' ||
    t === 'calendar_respond_event' ||
    t === 'outlook_create_event' ||
    t === 'outlook_update_event' ||
    t === 'outlook_delete_event' ||
    t === 'outlook_rsvp_event' ||
    t === 'outlook_respond_event'
  ) {
    const isOutlook = t.startsWith('outlook_');
    const where = isOutlook ? 'Outlook Calendar' : `Google Calendar${accountSuffix(a)}`;
    const title = clipClean(rawStr(a.summary ?? a.subject ?? a.title), 80);
    const eventId = clipClean(rawStr(a.eventId ?? a.id), 40);
    const start = clipClean(rawStr(a.start), 32);
    const end = clipClean(rawStr(a.end), 32);
    const windowStr = start && end ? ` (${start} → ${end})` : start ? ` (${start})` : '';
    const who = formatList(a.attendees ?? a.organizer, 3) || undefined;

    if (t.includes('delete')) {
      return mk({
        who,
        where,
        whatChanges: `Delete event ${title ? `"${title}"` : eventId || 'calendar event'}`,
        reversible: false,
      });
    }
    if (t.includes('rsvp') || t.includes('respond')) {
      const response = clipClean(rawStr(a.response ?? a.status ?? a.responseStatus ?? a.action), 30) || 'respond';
      return mk({
        who,
        where,
        whatChanges: `RSVP "${response}" to event ${title ? `"${title}"` : eventId || 'invite'}`,
        reversible: true,
      });
    }
    const verb = t.includes('update') ? 'Update' : 'Create';
    const targetLabel = title ? `"${title}"` : eventId ? `event ${eventId}` : 'event';
    return mk({
      who,
      where,
      whatChanges: `${verb} event ${targetLabel}${windowStr}`,
      reversible: true,
    });
  }

  // ── Messaging & Social Posts (Slack, Discord, Teams, iMessage, X, SMS, Phone) ─
  if (t === 'slack_post_message') {
    const channel = clipClean(rawStr(a.channel), 60);
    const isDm = /^D[A-Z0-9]{6,}$/.test(channel);
    const text = clipClean(rawStr(a.text), 130);
    return mk({
      who: channel || undefined,
      where: channel ? `Slack · ${channel}` : 'Slack',
      whatChanges: `${isDm ? 'Send DM' : 'Post message'}${a.thread_ts ? ' in thread' : ''}${text ? `: ${text}` : ''}`,
      reversible: false,
    });
  }

  if (t === 'channel_agent.post_reply' || t === 'team_agent.bot_post') {
    const channel = clipClean(rawStr(a.channelName ?? a.channel ?? a.channelId), 60);
    const provider = rawStr(a.provider).toLowerCase() === 'teams' ? 'Microsoft Teams' : 'Slack';
    const text = clipClean(rawStr(a.text ?? a.body), 130);
    return mk({
      who: channel || undefined,
      where: channel ? `${provider} · ${channel}` : provider,
      whatChanges: `Post bot reply${text ? `: ${text}` : ''}`,
      reversible: false,
    });
  }

  if (t === 'discord_send_message' || t === 'discord_send_dm') {
    const isDm = t === 'discord_send_dm';
    const target = clipClean(rawStr(isDm ? a.userId : a.channelId), 60);
    const text = clipClean(rawStr(a.text), 130);
    return mk({
      who: target || undefined,
      where: isDm ? 'Discord DM' : (target ? `Discord · ${target}` : 'Discord'),
      whatChanges: `${isDm ? 'Send DM' : 'Post message'}${text ? `: ${text}` : ''}`,
      reversible: false,
    });
  }

  if (t === 'teams_post_channel_message' || t === 'teams_send_chat_message') {
    const isChat = t === 'teams_send_chat_message';
    const target = clipClean(rawStr(isChat ? a.chatId : a.channelId), 60);
    const text = clipClean(rawStr(a.text), 130);
    return mk({
      who: target || undefined,
      where: isChat ? 'Microsoft Teams Chat' : (target ? `Microsoft Teams · ${target}` : 'Microsoft Teams'),
      whatChanges: `${isChat ? 'Send chat message' : 'Post channel message'}${a.replyToMessageId ? ' in thread' : ''}${text ? `: ${text}` : ''}`,
      reversible: false,
    });
  }

  if (t === 'imessage_send') {
    const device = clipClean(rawStr(a.device), 40);
    const text = clipClean(rawStr(a.text), 130);
    return mk({
      who: clipClean(rawStr(a.to), MAX_WHO) || undefined,
      where: device ? `iMessage (${device})` : 'iMessage',
      whatChanges: `Send iMessage${text ? `: ${text}` : ''}`,
      reversible: false,
    });
  }

  if (t === 'x_post') {
    const text = clipClean(rawStr(a.text), 140);
    const mode = a.replyToTweetId
      ? `Reply to post ${clipClean(rawStr(a.replyToTweetId), 32)}`
      : a.quoteTweetId
        ? `Quote post ${clipClean(rawStr(a.quoteTweetId), 32)}`
        : 'Publish post';
    return mk({
      who: 'Public on X',
      where: `X (Twitter)${accountSuffix(a)}`,
      whatChanges: `${mode}${text ? `: ${text}` : ''}`,
      reversible: false,
    });
  }

  if (t === 'send_sms' || t === 'sms_reply' || t === 'place_phone_call') {
    const text = clipClean(rawStr(a.text ?? a.message ?? a.script), 120);
    const verb = t === 'place_phone_call' ? 'Place phone call' : t === 'sms_reply' ? 'Send SMS reply' : 'Send SMS';
    return mk({
      who: clipClean(rawStr(a.to), MAX_WHO) || undefined,
      where: t === 'place_phone_call' ? 'Phone call' : 'SMS',
      whatChanges: `${verb}${text ? `: ${text}` : ''}`,
      reversible: false,
    });
  }

  if (t === 'meeting_chat_post') {
    const meeting = clipClean(rawStr(a.meeting), 70);
    const text = clipClean(rawStr(a.text), 130);
    return mk({
      who: 'Meeting participants',
      where: meeting ? `Meeting chat (${meeting})` : 'Meeting chat',
      whatChanges: `Post in meeting chat${text ? `: ${text}` : ''}`,
      reversible: false,
    });
  }

  // ── Asana Tasks ──────────────────────────────────────────────────────────
  if (t === 'asana_create_task' || t === 'asana_update_task') {
    const isCreate = t === 'asana_create_task';
    const name = clipClean(rawStr(a.name), 80);
    const project = clipClean(rawStr(a.project ?? a.workspace), 50);
    const due = clipClean(rawStr(a.dueOn), 24);
    const assignee = clipClean(rawStr(a.assignee), 60) || undefined;
    const taskId = clipClean(rawStr(a.taskId), 40);
    const changes: string[] = [];
    if (name) changes.push(`"${name}"`);
    if (typeof a.completed === 'boolean') changes.push(a.completed ? 'mark completed' : 'mark incomplete');
    if (due) changes.push(`due ${due}`);
    else if (a.dueOn === null) changes.push('clear due date');
    const notes = clipClean(rawStr(a.notes), 70);
    if (notes && changes.length < 2) changes.push(notes);
    return mk({
      who: assignee,
      where: project ? `Asana · ${project}` : 'Asana',
      whatChanges: isCreate
        ? `Create task ${changes.join(' · ') || 'in Asana'}`
        : `Update task ${taskId}${changes.length ? ` (${changes.join(', ')})` : ''}`,
      reversible: true,
    });
  }

  // ── Google Drive / Docs / Sheets / Slides / OneDrive / Notes ─────────────
  if (t === 'docs_create_document' || t === 'docs_append_text') {
    const isCreate = t === 'docs_create_document';
    const title = clipClean(rawStr(a.title), 80);
    const docId = clipClean(rawStr(a.documentId), 40);
    const snippet = clipClean(rawStr(a.bodyText ?? a.text), 90);
    return mk({
      where: `Google Docs${accountSuffix(a)}`,
      whatChanges: isCreate
        ? `Create doc "${title || 'Untitled'}"${snippet ? ` — ${snippet}` : ''}`
        : `Append to doc ${docId}${snippet ? `: ${snippet}` : ''}`,
      reversible: true,
    });
  }

  if (t === 'sheets_create_spreadsheet' || t === 'sheets_write_values' || t === 'sheets_append_rows') {
    const rowCount = Array.isArray(a.rows) ? a.rows.length : 0;
    const rowLabel = rowCount ? `${rowCount} row${rowCount === 1 ? '' : 's'}` : 'data';
    const range = clipClean(rawStr(a.range ?? a.sheetTitle), 48);
    if (t === 'sheets_create_spreadsheet') {
      return mk({
        where: `Google Sheets${accountSuffix(a)}`,
        whatChanges: `Create spreadsheet "${clipClean(rawStr(a.title), 80) || 'Untitled'}"${rowCount ? ` (${rowLabel})` : ''}`,
        reversible: true,
      });
    }
    const sid = clipClean(rawStr(a.spreadsheetId), 40);
    const verb = t === 'sheets_append_rows' ? 'Append' : 'Write';
    return mk({
      where: `Google Sheets${accountSuffix(a)}`,
      whatChanges: `${verb} ${rowLabel} in ${sid}${range ? ` (${range})` : ''}`,
      reversible: true,
    });
  }

  if (t === 'slides_create_presentation') {
    const slideCount = Array.isArray(a.slides) ? a.slides.length : 0;
    return mk({
      where: `Google Slides${accountSuffix(a)}`,
      whatChanges: `Create presentation "${clipClean(rawStr(a.title), 80) || 'Untitled'}"${slideCount ? ` (${slideCount} slide${slideCount === 1 ? '' : 's'})` : ''}`,
      reversible: true,
    });
  }

  if (t === 'drive_upload_file' || t === 'drive_create_folder') {
    const name = clipClean(rawStr(a.name), 80) || 'file';
    const convert = clipClean(rawStr(a.convertTo), 20);
    return mk({
      where: `Google Drive${accountSuffix(a)}`,
      whatChanges: t === 'drive_create_folder'
        ? `Create folder "${name}"`
        : `Upload file "${name}"${convert ? ` (as Google ${convert})` : ''}`,
      reversible: true,
    });
  }

  if (t === 'onedrive_upload_file') {
    const name = clipClean(rawStr(a.name), 80) || 'file';
    const folder = clipClean(rawStr(a.folderPath), 60);
    return mk({
      where: folder ? `OneDrive · /${folder.replace(/^\/+/, '')}` : 'OneDrive',
      whatChanges: `Upload file "${name}"`,
      reversible: true,
    });
  }

  if (t === 'local_write_file') {
    const filePath = clipClean(rawStr(a.path), 140) || 'local file';
    const dev = clipClean(rawStr(a.device), 48);
    const bytes = typeof a.content === 'string' ? Buffer.byteLength(a.content, 'utf8') : 0;
    return mk({
      who: dev ? `Your paired computer (${dev})` : 'Your paired computer',
      where: filePath,
      whatChanges: `Write ${bytes} bytes to local file "${filePath}"`,
      reversible: false,
    });
  }

  if (t === 'create_note' || t === 'edit_note') {
    const title = clipClean(rawStr(a.title), 80);
    const noteId = clipClean(rawStr(a.noteId), 40);
    return mk({
      where: 'Digby Notes',
      whatChanges: t === 'create_note'
        ? `Create note${title ? ` "${title}"` : ''}`
        : `Edit note ${title ? `"${title}"` : noteId}`,
      reversible: true,
    });
  }

  // ── Browser Actions & Form Submits ───────────────────────────────────────
  if (t === 'browser.saved_login_reuse') {
    const host = safeHostLabel(a.host ?? a.url) || 'site';
    return mk({
      where: `Browser · ${host}`,
      whatChanges: `Sign in to ${host} using a saved login`,
      reversible: true,
    });
  }

  if (/^browser(?:[._-]|$)/i.test(t) || /form_submit|submit_form/i.test(t)) {
    const host = safeHostLabel(a.url ?? a.host ?? a.origin ?? a.site);
    const formName = clipClean(rawStr(a.formName ?? a.form ?? a.action ?? a.button ?? a.task ?? a.goal), 90);
    const fieldNames = a.fields && typeof a.fields === 'object' && !Array.isArray(a.fields)
      ? Object.keys(a.fields as Record<string, unknown>).filter(Boolean).slice(0, 5)
      : [];
    const fieldNote = fieldNames.length ? ` (fields: ${fieldNames.join(', ')})` : '';
    const isSubmit = /submit|checkout|order|pay|book|confirm|form/i.test(`${t} ${formName}`);
    return mk({
      who: formatRecipients(a),
      where: host ? `Browser · ${host}` : 'Browser',
      whatChanges: `${isSubmit ? 'Submit browser form' : 'Run browser action'}${formName ? `: ${formName}` : ''}${fieldNote}`,
      reversible: !isSubmit && !amount,
    });
  }

  // ── Digby Platform & Destructive Tools ───────────────────────────────────
  if (t === 'send_chat_message' || t === 'send_to_instance') {
    const target = clipClean(rawStr(a.chatId ?? a.instanceId ?? a.target), 60);
    const content = clipClean(rawStr(a.content ?? a.message ?? a.text), 120);
    return mk({
      who: target || undefined,
      where: t === 'send_to_instance' ? 'Paired Digby instance' : 'Digby chat',
      whatChanges: `Send message${content ? `: ${content}` : ''}`,
      reversible: false,
    });
  }

  if (t === 'schedule_message' || t === 'update_schedule' || t === 'cancel_schedule' || t === 'pause_schedule' || t === 'resume_schedule') {
    const prompt = clipClean(rawStr(a.prompt), 90);
    const schedId = clipClean(rawStr(a.id ?? a.scheduleId), 40);
    const verb = titleCase(humanizeToken(t));
    return mk({
      where: 'Digby Schedules',
      whatChanges: `${verb}${schedId ? ` ${schedId}` : ''}${prompt ? `: ${prompt}` : ''}`,
      reversible: t !== 'cancel_schedule',
    });
  }

  if (t === 'start_coding_session' || t === 'configure_workspace' || t === 'import_repo') {
    const title = clipClean(rawStr(a.title ?? a.repo ?? a.url), 80);
    const prompt = clipClean(rawStr(a.prompt), 90);
    return mk({
      where: 'Digby Coding Workspace',
      whatChanges: `${titleCase(humanizeToken(t))}${title ? ` "${title}"` : ''}${prompt ? ` — ${prompt}` : ''}`,
      reversible: true,
    });
  }

  if (t === 'create_share_link' || t === 'share_canvas' || t === 'share_project') {
    return mk({
      who: 'Anyone with the link',
      where: 'Digby Sharing',
      whatChanges: `${titleCase(humanizeToken(t))}${a.title || a.id ? ` (${clipClean(rawStr(a.title ?? a.id), 60)})` : ''}`,
      reversible: true,
    });
  }

  if (t.startsWith('delete_') || t.startsWith('remove_')) {
    const target = clipClean(rawStr(a.title ?? a.name ?? a.id ?? a.chatId ?? a.projectId ?? a.documentId ?? a.canvasId), 80);
    return mk({
      where: 'Digby',
      whatChanges: `${titleCase(humanizeToken(t))}${target ? ` ${target}` : ''}`,
      reversible: false,
    });
  }

  // ── Generic MCP / Plugin / Fallback Writes ───────────────────────────────
  let where = 'External service';
  let actionLabel = humanizeToken(t || 'action');
  let tail = t;

  if (isUserMcpName(t)) {
    const m = /^mcp_([a-z0-9-]+)_(.+)$/i.exec(t);
    if (m) {
      where = `MCP · ${titleCase(humanizeToken(m[1]))}`;
      tail = m[2];
      actionLabel = humanizeToken(m[2]);
    } else {
      where = 'MCP server';
    }
  } else if (/^plugin_[a-z0-9]{1,12}_/i.test(t)) {
    const m = /^plugin_([a-z0-9]{1,12})_(.+)$/i.exec(t);
    if (m) {
      where = `Plugin · ${titleCase(humanizeToken(m[1]))}`;
      tail = m[2];
      actionLabel = humanizeToken(m[2]);
    } else {
      where = 'Plugin';
    }
  } else {
    const host = safeHostLabel(a.url ?? a.host);
    if (host) where = host;
  }

  const category = categorizeTool(t, a);
  const who = formatRecipients(a)
    ?? (clipClean(rawStr(a.assignee ?? a.user ?? a.customer ?? a.email ?? a.channel ?? a.owner ?? a.account), MAX_WHO) || undefined);

  const primaryField = clipClean(
    rawStr(a.title ?? a.subject ?? a.name ?? a.summary ?? a.text ?? a.body ?? a.message ?? a.description ?? a.content),
    100,
  );
  const safeSummary = primaryField || summarizeSafeObject(a, 120);
  const whatChanges = `${titleCase(actionLabel)}${safeSummary ? `: ${safeSummary}` : ''}`;

  const irreversibleCategory =
    category === 'delete' ||
    category === 'payments' ||
    category === 'email_send' ||
    category === 'messages' ||
    category === 'public_post' ||
    category === 'phone_call' ||
    category === 'sms_send';
  const reversible = !irreversibleCategory && !amount && !IRREVERSIBLE_TAIL_RE.test(tail);

  return mk({
    who,
    where,
    whatChanges,
    reversible,
  });
}

// ── Public API: extractExternalReceipt ───────────────────────────────────────

/** Purely internal Digby platform tools that never mint an external record receipt unless an explicit external HTTPS URL is returned. */
const INTERNAL_NON_EXTERNAL_TOOLS: ReadonlySet<string> = new Set([
  'cancel_schedule',
  'pause_schedule',
  'resume_schedule',
  'schedule_message',
  'update_schedule',
  'start_coding_session',
  'configure_workspace',
  'stop_run',
  'send_chat_message',
  'answer_chat_question',
  'approve_request',
  'set_chat_autonomy',
  'set_chat_instructions',
  'set_chat_capability',
  'cancel_confirmation',
  'dismiss_owner_question',
  'set_model_role',
  'set_model_role_fallback',
  'add_project_member',
  'remove_project_member',
  'delete_chat',
  'delete_project',
  'remove_knowledge_document',
  'delete_canvas',
  'delete_document',
  'delete_chat_upload',
  'scrape_as_markdown',
  'scrape_batch',
  'search_engine',
  'web_pipe',
  'youtube_pipe',
]);

const URL_KEYS_PRIORITY: readonly string[] = [
  'htmlLink',
  'webLink',
  'webUrl',
  'webViewLink',
  'permalink_url',
  'permalink',
  'spreadsheetUrl',
  'presentationUrl',
  'documentUrl',
  'html_url',
  'issue_url',
  'pr_url',
  'link',
  'url',
  'href',
];

const RECORD_ID_KEYS_PRIORITY: readonly string[] = [
  'messageId',
  'draftId',
  'eventId',
  'documentId',
  'spreadsheetId',
  'presentationId',
  'fileId',
  'folderId',
  'taskId',
  'taskGid',
  'gid',
  'tweetId',
  'issueKey',
  'issueId',
  'prNumber',
  'itemId',
  'callSid',
  'messageSid',
  'sid',
  'ts',
  'messageTs',
  'recordId',
  'externalId',
  'filterId',
  'labelId',
  'id',
];

const INTERNAL_ONLY_ID_KEYS: ReadonlySet<string> = new Set([
  'chatId',
  'sessionId',
  'scheduleId',
  'confirmationId',
  'userId',
  'runId',
  'projectId',
  'ownerId',
  'workspaceId',
]);

const TEXT_RECORD_ID_RE = /\b(documentId|spreadsheetId|presentationId|fileId|folderId|messageId|draftId|eventId|taskId|taskGid|gid|tweetId|labelId|filterId|itemId|issueId|callSid|messageSid|recordId|ts)\s*[:=#]?\s*([A-Za-z0-9_.:-]{2,80})/i;
const ISSUE_KEY_RE = /\b([A-Z][A-Z0-9]{1,9}-\d{1,7})\b/;
const HTTPS_URL_RE = /https:\/\/[^\s<>"'`)\]}]+/gi;

function sanitizeHttpsUrl(raw: string): string | null {
  let candidate = raw.trim().replace(/[.,;:!?)\]}'"]+$/, '');
  if (!candidate || candidate.length > MAX_URL) return null;
  let parsed: URL;
  try {
    parsed = new URL(candidate);
  } catch {
    return null;
  }
  if (parsed.protocol !== 'https:') return null;
  // Never surface credentials in URLs
  if (parsed.username || parsed.password) return null;
  const host = parsed.hostname.toLowerCase();
  if (!host || host === 'localhost' || host === '127.0.0.1' || host === '::1' || host.endsWith('.local') || host.endsWith('.internal')) {
    return null;
  }
  // Drop secret-bearing query parameters so approval receipts never leak tokens
  let mutated = false;
  for (const key of Array.from(parsed.searchParams.keys())) {
    if (SENSITIVE_QUERY_PARAM_RE.test(key)) {
      parsed.searchParams.delete(key);
      mutated = true;
    }
  }
  candidate = mutated ? parsed.toString() : candidate;
  // Double-check against credential scanner
  if (scrubCredentials(candidate) !== candidate) return null;
  return candidate;
}

function findUrlInObject(obj: unknown, depth = 0): string | null {
  if (!obj || typeof obj !== 'object' || depth > 4) return null;
  if (Array.isArray(obj)) {
    for (const item of obj.slice(0, 10)) {
      const found = findUrlInObject(item, depth + 1);
      if (found) return found;
    }
    return null;
  }
  const rec = obj as Record<string, unknown>;
  for (const key of URL_KEYS_PRIORITY) {
    const val = rec[key];
    if (typeof val === 'string' && val.trim()) {
      const safe = sanitizeHttpsUrl(val);
      if (safe) return safe;
    }
  }
  for (const nestedKey of ['ids', 'data', 'result', 'event', 'task', 'message', 'file', 'item', 'issue', 'pull_request']) {
    if (rec[nestedKey] && typeof rec[nestedKey] === 'object') {
      const found = findUrlInObject(rec[nestedKey], depth + 1);
      if (found) return found;
    }
  }
  return null;
}

function findUrlInText(text: string): string | null {
  HTTPS_URL_RE.lastIndex = 0;
  let m: RegExpExecArray | null;
  while ((m = HTTPS_URL_RE.exec(text)) !== null) {
    const safe = sanitizeHttpsUrl(m[0]);
    if (safe) return safe;
  }
  return null;
}

function cleanRecordId(raw: unknown): string | null {
  const s = rawStr(raw).trim();
  if (!s || s.length > MAX_RECORD_ID) return null;
  if (/^https?:\/\//i.test(s)) return null;
  const scrubbed = scrubCredentials(s);
  if (scrubbed !== s || scrubbed.includes('[REDACTED')) return null;
  return s;
}

function findRecordIdInObject(obj: unknown, depth = 0): string | null {
  if (!obj || typeof obj !== 'object' || depth > 4) return null;
  if (Array.isArray(obj)) {
    for (const item of obj.slice(0, 5)) {
      const found = findRecordIdInObject(item, depth + 1);
      if (found) return found;
    }
    return null;
  }
  const rec = obj as Record<string, unknown>;
  // Prefer `ids` sub-object first (Google / Connector / Microsoft write envelopes)
  if (rec.ids && typeof rec.ids === 'object' && !Array.isArray(rec.ids)) {
    const idsRec = rec.ids as Record<string, unknown>;
    for (const key of RECORD_ID_KEYS_PRIORITY) {
      if (INTERNAL_ONLY_ID_KEYS.has(key)) continue;
      const val = cleanRecordId(idsRec[key]);
      if (val) return val;
    }
  }
  for (const key of RECORD_ID_KEYS_PRIORITY) {
    if (INTERNAL_ONLY_ID_KEYS.has(key)) continue;
    const val = cleanRecordId(rec[key]);
    if (val) return val;
  }
  for (const nestedKey of ['data', 'result', 'event', 'task', 'file', 'item', 'issue', 'pull_request']) {
    if (rec[nestedKey] && typeof rec[nestedKey] === 'object') {
      const found = findRecordIdInObject(rec[nestedKey], depth + 1);
      if (found) return found;
    }
  }
  return null;
}

function findRecordIdInText(text: string): string | null {
  const m = TEXT_RECORD_ID_RE.exec(text);
  if (m?.[2]) {
    const clean = cleanRecordId(m[2]);
    if (clean) return clean;
  }
  const issue = ISSUE_KEY_RE.exec(text);
  if (issue?.[1]) {
    return issue[1];
  }
  return null;
}

function receiptLabelFor(tool: string, url?: string): string {
  const t = String(tool ?? '').trim();
  if (url) {
    try {
      const u = new URL(url);
      const host = u.hostname.toLowerCase();
      if (host === 'docs.google.com') {
        if (u.pathname.startsWith('/spreadsheets')) return 'Google Sheet';
        if (u.pathname.startsWith('/presentation')) return 'Google Slides';
        return 'Google Doc';
      }
      if (host === 'drive.google.com') return 'Google Drive file';
      if (host === 'calendar.google.com') return 'Google Calendar event';
      if (host === 'mail.google.com') return 'Gmail message';
      if (host.endsWith('.slack.com') || host === 'slack.com') return 'Slack message';
      if (host === 'app.asana.com') return 'Asana task';
      if (host === 'github.com') {
        if (/\/pull\/\d+/.test(u.pathname)) return 'GitHub pull request';
        if (/\/issues\/\d+/.test(u.pathname)) return 'GitHub issue';
        return 'GitHub record';
      }
      if (host === 'x.com' || host === 'twitter.com') return 'Post on X';
      if (host.includes('outlook.office') || host.includes('outlook.live')) {
        return t.includes('event') ? 'Outlook Calendar event' : 'Outlook email';
      }
      if (host.includes('sharepoint.') || host.includes('onedrive.')) return 'OneDrive file';
      if (host === 'linear.app') return 'Linear issue';
      if (host === 'notion.so' || host.endsWith('.notion.so') || host.endsWith('.notion.site')) return 'Notion page';
    } catch { /* fall through to tool-based label */ }
  }

  switch (t) {
    case 'gmail_send_email':
    case 'send_email_as_digby':
      return 'Sent email in Gmail';
    case 'gmail_create_draft':
    case 'gmail_manage_draft':
      return 'Gmail draft';
    case 'gmail_delete_message':
    case 'gmail_trash_message':
    case 'gmail_modify_labels':
    case 'gmail_insert_message':
      return 'Gmail message';
    case 'outlook_send_mail':
    case 'outlook_reply':
      return 'Sent email in Outlook';
    case 'outlook_create_draft':
      return 'Outlook draft';
    case 'calendar_create_event':
    case 'calendar_update_event':
    case 'calendar_rsvp_event':
    case 'calendar_respond_event':
      return 'Google Calendar event';
    case 'outlook_create_event':
    case 'outlook_update_event':
    case 'outlook_rsvp_event':
    case 'outlook_respond_event':
      return 'Outlook Calendar event';
    case 'slack_post_message':
    case 'channel_agent.post_reply':
    case 'team_agent.bot_post':
      return 'Slack message';
    case 'discord_send_message':
    case 'discord_send_dm':
      return 'Discord message';
    case 'teams_post_channel_message':
    case 'teams_send_chat_message':
      return 'Teams message';
    case 'imessage_send':
      return 'iMessage';
    case 'x_post':
      return 'Post on X';
    case 'send_sms':
    case 'sms_reply':
      return 'SMS message';
    case 'place_phone_call':
      return 'Phone call';
    case 'asana_create_task':
    case 'asana_update_task':
      return 'Asana task';
    case 'docs_create_document':
    case 'docs_append_text':
      return 'Google Doc';
    case 'sheets_create_spreadsheet':
    case 'sheets_write_values':
    case 'sheets_append_rows':
      return 'Google Sheet';
    case 'slides_create_presentation':
      return 'Google Slides';
    case 'drive_upload_file':
    case 'drive_create_folder':
      return 'Google Drive file';
    case 'onedrive_upload_file':
      return 'OneDrive file';
    default: {
      if (isUserMcpName(t)) {
        const m = /^mcp_([a-z0-9-]+)_/i.exec(t);
        if (m) return `${titleCase(humanizeToken(m[1]))} record`;
      }
      if (/^plugin_([a-z0-9]{1,12})_/i.test(t)) {
        const m = /^plugin_([a-z0-9]{1,12})_/i.exec(t);
        if (m) return `${titleCase(humanizeToken(m[1]))} record`;
      }
      return 'External record';
    }
  }
}

/**
 * Extract a clickable external HTTPS receipt URL and/or external record ID
 * from a tool execution result. Returns `null` when the output is a refusal,
 * error, staged card, or carries no external URL/record ID. Pure; never throws.
 */
export function extractExternalReceipt(tool: string, output: string): ExternalReceipt | null {
  const t = String(tool ?? '').trim();
  const raw = typeof output === 'string' ? output.trim() : '';
  if (!raw) return null;

  // Reject plain-text failure/refusal shapes early
  if (/^(?:Error|NOT SENT|NOT POSTED|NOT DONE|Cannot post)\b/i.test(raw)) return null;
  if (t && raw.toLowerCase().startsWith(`${t.toLowerCase()} failed:`)) return null;

  let parsed: unknown = null;
  if (raw.startsWith('{') || raw.startsWith('[')) {
    try {
      parsed = JSON.parse(raw);
    } catch {
      parsed = null;
    }
  }

  if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
    const env = parsed as Record<string, unknown>;
    if (env.ok === false || env.needsConfirmation === true || env.handoff === true) return null;
    // Also reject nested failure text in `message`
    if (typeof env.message === 'string' && /^(?:Error|NOT SENT|NOT POSTED|NOT DONE)\b/i.test(env.message.trim())) {
      return null;
    }
  }

  // Extract HTTPS URL (JSON structured fields first, then text fallback)
  let url: string | null = parsed ? findUrlInObject(parsed) : null;
  if (!url) {
    const textToScan = parsed && typeof (parsed as Record<string, unknown>).message === 'string'
      ? `${(parsed as Record<string, unknown>).message}\n${raw}`
      : raw;
    url = findUrlInText(textToScan);
  }

  // Internal non-external platform tools only emit a receipt if an actual external HTTPS URL was returned
  if (INTERNAL_NON_EXTERNAL_TOOLS.has(t) && !url) return null;

  // Extract external record ID
  let recordId: string | null = parsed ? findRecordIdInObject(parsed) : null;
  if (!recordId) {
    const textToScan = parsed && typeof (parsed as Record<string, unknown>).message === 'string'
      ? String((parsed as Record<string, unknown>).message)
      : raw;
    recordId = findRecordIdInText(textToScan);
  }

  if (!url && !recordId) return null;

  const receipt: ExternalReceipt = {
    label: receiptLabelFor(t, url ?? undefined),
  };
  if (url) receipt.url = url;
  if (recordId) receipt.recordId = recordId;
  return receipt;
}

/**
 * Phase 2D (G13) — Cross-Channel Verified-Owner Job & Confirmation Steering.
 *
 * Lets a VERIFIED PAIRED OWNER steer recent jobs and approve/reject staged
 * confirmations from private 1:1 messaging channels (Telegram DM, Slack DM,
 * WhatsApp DM, Discord DM, private email) without crossing any privacy fence.
 *
 * Hard security invariants (fail-closed):
 *   1. PRIVACY FENCE: ONLY verified paired owners (`verifiedOwner === true`) on
 *      a private 1:1 DM or private direct email (`isPrivateDm === true`,
 *      `!isPublic`, `!isGroup`). Public/private Slack channels, Discord guilds,
 *      Telegram groups/supergroups/channels, group iMessages, and third-party
 *      allowlisted contacts NEVER reach approval execution or parent-job
 *      steering.
 *   2. ADULT GUARD: child accounts, deleted users, and unreadable user rows
 *      fail closed (never approve actions or steer chats).
 *   3. GHOST ISOLATION: ghost chats are NEVER candidates for cross-channel
 *      steering and their staged confirmations never leave Digby.
 *   4. NO SHARED/TEAM LEAKS: parent-job steering strictly excludes shared chats
 *      (`ChatMember`), named/team agent chats (`namedAgentId`), shared-project
 *      chats (`ProjectMember` with other users), and group threads.
 *   5. SINGLE EXECUTION PATH: approvals and rejections execute through the exact
 *      same `confirmPendingConfirmationForOwner` / `cancelPendingConfirmationForOwner`
 *      functions as the Inbox REST endpoints (with `ownerBrowser: false` so
 *      minted secrets never leave for external messaging platforms).
 *   6. NEVER GUESS: ambiguous multi-confirmation approvals return a concise
 *      numbered list (`1. ...`, `2. ...`); ambiguous parent chats or fresh
 *      unrelated questions return `null` and fall through normally.
 *
 * Pure-leaf static imports only (no top-level config/database or config/redis
 * imports) so keyless Jest graphs stay isolated.
 */

import { buildApprovalPreview, type ExternalReceipt } from '../action-rules/approval-preview';
import { redactOutboundSecrets } from '../platform/secret-scan';
import type { InboundMessage } from './inbound.types';

/** Pending confirmations created within the last 24h are eligible for quick steering. */
export const PENDING_CONFIRMATION_STEERING_WINDOW_MS = 24 * 60 * 60 * 1000;

/** Recent owner chats updated within the last 6h are eligible for parent-job steering. */
export const PARENT_JOB_STEERING_WINDOW_MS = 6 * 60 * 60 * 1000;

const MAX_CONFIRMATION_LIST_ITEMS = 8;
const MAX_CRISP_CONFIRMATION_CHARS = 220;

export type OwnerSteeringChannel =
  | 'telegram'
  | 'slack'
  | 'discord'
  | 'whatsapp'
  | 'email'
  | 'imessage'
  | 'signal'
  | 'matrix'
  | 'homeassistant'
  | 'sms';

export interface OwnerSteeringContext {
  userId: string;
  channel: OwnerSteeringChannel;
  /** True ONLY when authenticated as the Digby account owner via a verified pairing link. */
  verifiedOwner: boolean;
  /** True ONLY for a private 1:1 DM or private direct email (never a channel, guild, or group). */
  isPrivateDm: boolean;
  isPublic?: boolean;
  isGroup?: boolean;
}

export interface PendingConfirmationRow {
  id: string;
  userId: string;
  chatId: string;
  tool: string;
  args: unknown;
  summary: string;
  status: string;
  createdAt: Date;
  expiresAt: Date;
}

export interface SteeringChatCandidate {
  id: string;
  userId: string;
  title: string;
  updatedAt: Date;
  ghostMode?: boolean | null;
  archivedAt?: Date | null;
  isSupervisor?: boolean | null;
  isProjectSupervisor?: boolean | null;
  namedAgentId?: string | null;
  projectId?: string | null;
  /** Optional inline flags for lightweight test doubles. */
  isShared?: boolean;
  isGroup?: boolean;
  memberCount?: number;
}

export interface ConfirmationIntent {
  kind: 'approve' | 'reject';
  /** 1-based list index when explicitly named (e.g. `approve 1`, `cancel #2`). */
  index?: number;
  /** Confirmation id or short prefix when explicitly named (e.g. `cf_a1b2c3d4`). */
  confirmationRef?: string;
  /** Optional target phrase (e.g. `the email to Alex`, `calendar invite`). */
  targetHint?: string;
}

export type ConfirmationSteeringResult =
  | { handled: false }
  | {
      handled: true;
      action: 'approved' | 'cancelled' | 'disambiguate' | 'error';
      reply: string;
      confirmationId?: string;
      chatId?: string;
      receipt?: ExternalReceipt;
    };

export interface ParentSteeringTarget {
  chatId: string;
  title: string;
  reason: 'reply_to_match' | 'title_match' | 'pending_confirmation' | 'sole_recent_chat';
}

export interface OwnerSteeringDeps {
  now?: () => number;
  isAdultUser?: (userId: string) => Promise<boolean>;
  listPendingConfirmations?: (userId: string) => Promise<PendingConfirmationRow[]>;
  isGhostChat?: (chatId: string) => Promise<boolean>;
  confirmAction?: (
    userId: string,
    confirmationId: string,
  ) => Promise<import('../confirmations.controller').ConfirmPendingOwnerResult>;
  cancelAction?: (
    userId: string,
    confirmationId: string,
  ) => Promise<import('../confirmations.controller').CancelPendingOwnerResult>;
  listRecentPrivateOwnerChats?: (userId: string, since: Date) => Promise<SteeringChatCandidate[]>;
}

// ── Privacy fences (fail-closed) ─────────────────────────────────────────────

/**
 * Strict fail-closed privacy gate: steering is allowed ONLY when a verified
 * paired owner sends on a private 1:1 DM / private email.
 */
export function isPrivateVerifiedOwnerChannel(ctx: OwnerSteeringContext): boolean {
  if (!ctx || typeof ctx.userId !== 'string' || !ctx.userId.trim()) return false;
  if (ctx.verifiedOwner !== true) return false;
  if (ctx.isPrivateDm !== true) return false;
  if (ctx.isPublic === true) return false;
  if (ctx.isGroup === true) return false;
  return true;
}

/**
 * True ONLY for a private 1:1 Telegram DM with the bot.
 * Rejects groups, supergroups, channels, forum chats, and negative chat IDs.
 */
export function isPrivateTelegramUpdate(message: any): boolean {
  if (!message || typeof message !== 'object') return false;
  const chat = message.chat;
  if (!chat || typeof chat !== 'object') return false;
  if (chat.is_forum === true) return false;
  if (typeof chat.type === 'string' && chat.type !== 'private') return false;
  const numericId = Number(chat.id);
  if (!Number.isFinite(numericId) || numericId <= 0) return false;
  return true;
}

/**
 * True ONLY when an AGT-2 InboundMessage comes from a verified paired owner
 * (`verifiedOwner === true`) on a private 1:1 DM or private direct email.
 * Public/private Slack channels, Discord guilds, group chats, and third-party
 * allowlisted iMessage contacts ALWAYS return false.
 */
export function isPrivateInboundOwnerMessage(msg: InboundMessage, verifiedOwner: boolean): boolean {
  if (!verifiedOwner) return false;
  if (msg.isPublic === true || msg.isGroup === true) return false;
  switch (msg.replyTarget.channel) {
    case 'slack':
      return msg.replyTarget.isDm === true;
    case 'discord':
      return msg.replyTarget.isGuild === false;
    case 'whatsapp':
      return true;
    case 'email':
      return true;
    case 'imessage':
      return Boolean(msg.replyTarget.to) && !msg.isGroup;
    case 'signal':
      return !msg.replyTarget.groupId;
    case 'matrix':
      return !msg.replyTarget.isPublic;
    case 'homeassistant':
      return true;
    default:
      return false;
  }
}

// ── Text normalization & intent detection ────────────────────────────────────

const SLASH_OR_PAIR_CMD_RE = /^(?:\/(?:new|reset|start|help)(?:@\S+)?(?:\s|$)|pair\s+[a-z0-9-]{4,}|answer(?:\s|$))/i;
const EMAIL_SUBJECT_PREFIX_RE = /^Subject:\s*([^\n]*)\n\n([\s\S]*)$/i;
const APPROVAL_ALERT_REPLY_RE = /\b(approval|approve|confirm(?:ation)?|staged|waiting for your (?:approval|confirmation)|pending approvals?|reply "approve)\b/i;
const DIGBY_JOB_ALERT_REPLY_RE =
  /(deeper findings are ready|still working|finished|completed|ready in "|scheduled|reminder|draft ready|staged|pending approval|alert|digby update|follow-?through)/i;

/** Strip email `Subject: ...\n\n` envelope while preserving the subject as an optional target hint. */
export function extractSteeringBody(
  rawText: string,
  channel: OwnerSteeringChannel,
): { body: string; subjectHint?: string } {
  const trimmed = String(rawText ?? '').trim();
  if (channel === 'email') {
    const m = EMAIL_SUBJECT_PREFIX_RE.exec(trimmed);
    if (m) {
      const subject = m[1].replace(/^(?:(?:re|fwd|fw)\s*:\s*)+/gi, '').trim();
      const body = m[2].trim();
      return { body, ...(subject ? { subjectHint: subject } : {}) };
    }
  }
  return { body: trimmed };
}

/** Guard against modification caveats ("looks good, but move it to Thursday") — those must steer, never execute stale args. */
const MODIFICATION_CAVEAT_RE =
  /\b(but|except|instead|however|actually|wait|first|change|move|reschedule|edit|update|rewrite|only|remove|drop|add|shorter|longer|delay|push|hold off)\b/i;

const EXPLICIT_APPROVE_BARE_RE =
  /^(?:(?:please\s+)?(?:approve|approved|confirm|confirmed)(?:\s+(?:it|that|this))?|(?:yes|yep|yeah|yup|ok|okay|sure|lgtm|looks good|sounds good)(?:[,.\s!]+(?:please[,.\s!]+)?)?(?:go ahead|do it|send it|ship it|approve(?:\s+(?:it|that|this))?|confirm(?:\s+(?:it|that|this))?|proceed|run it|post it|book it|create it|schedule it)|go ahead(?:\s+and\s+(?:send|do|post|book|create|schedule|run)\s+(?:it|that|this))?|send it|ship it)(?:[,.!\s]+(?:please|thanks|thank you|thx))?[.!\s]*$/i;

const EXPLICIT_REJECT_BARE_RE =
  /^(?:(?:no|nope|nah)(?:[,.\s!]+))?(?:reject(?:ed)?(?:\s+(?:it|that|this))?|cancel(?:\s+(?:it|that|this))?|don'?t\s+(?:send|do|post|go ahead|proceed|book|schedule|run)(?:\s+(?:it|that|this))?|do\s+not\s+(?:send|do|post|go ahead|proceed|book|schedule|run)(?:\s+(?:it|that|this))?|skip\s+(?:it|that|this)|dismiss\s+(?:it|that|this)|drop\s+(?:it|that|this)|abort(?:\s+(?:it|that|this))?)(?:[,.!\s]+(?:please|thanks|thank you|thx))?[.!\s]*$/i;

const EXPLICIT_APPROVE_INDEX_RE =
  /^(?:(?:yes|yep|yeah|ok|okay|sure|please)[,.\s]+)?(?:approve|confirm|send|run|go ahead(?:\s+with)?|yes)\s+(?:with\s+)?#?(\d{1,2})(?:[,.!\s]+(?:please|thanks|thank you))?[.!\s]*$/i;

const EXPLICIT_REJECT_INDEX_RE =
  /^(?:(?:no|nope|please)[,.\s]+)?(?:cancel|reject|skip|dismiss|drop|abort|don'?t\s+send|do\s+not\s+send)\s+#?(\d{1,2})(?:[,.!\s]+(?:please|thanks|thank you))?[.!\s]*$/i;

const INDEX_FIRST_APPROVE_RE = /^#?(\d{1,2})[\s,:-]+(?:approve|approved|confirm|confirmed|go ahead|send it)[.!\s]*$/i;
const INDEX_FIRST_REJECT_RE = /^#?(\d{1,2})[\s,:-]+(?:cancel|reject|rejected|skip|dismiss|don'?t send|do not send)[.!\s]*$/i;

const APPROVE_REF_RE = /^(?:approve|confirm|go ahead(?:\s+with)?)\s+(cf_[0-9a-f-]{6,})[.!\s]*$/i;
const REJECT_REF_RE = /^(?:cancel|reject|skip|dismiss|abort|don'?t\s+send|do\s+not\s+send)\s+(cf_[0-9a-f-]{6,})[.!\s]*$/i;

const APPROVE_TARGET_RE =
  /^(?:(?:yes|yep|please)[,.\s]+)?(?:approve|confirm|go ahead\s+with)\s+(?:the\s+)?([^\n]{2,90}?)(?:[,.!\s]+(?:please|thanks))?[.!\s]*$/i;

const REJECT_TARGET_RE =
  /^(?:(?:no|nope|please)[,.\s]+)?(?:cancel|reject|skip|dismiss|don'?t\s+send|do\s+not\s+send)\s+(?:the\s+)?([^\n]{2,90}?)(?:[,.!\s]+(?:please|thanks))?[.!\s]*$/i;

const REPLY_APPROVAL_SHORT_YES_RE = /^(?:yes|yep|yeah|yup|ok|okay|sure|looks good|sounds good|lgtm|approved?)[.!\s]*$/i;
const REPLY_APPROVAL_SHORT_NO_RE = /^(?:no|nope|nah|don'?t|stop|never ?mind)[.!\s]*$/i;

/**
 * Classify whether a private-owner message is a crisp approval or rejection of
 * a pending confirmation. Pure and high-precision: returns `null` for slash
 * commands, normal chat messages, or modification requests with caveats.
 */
export function parseConfirmationSteeringIntent(
  rawText: string,
  opts: { channel?: OwnerSteeringChannel; replyToText?: string } = {},
): ConfirmationIntent | null {
  const { body } = extractSteeringBody(rawText, opts.channel ?? 'telegram');
  if (!body || body.length > MAX_CRISP_CONFIRMATION_CHARS) return null;
  if (SLASH_OR_PAIR_CMD_RE.test(body)) return null;
  // Multi-sentence paragraphs are not crisp confirmation taps.
  if (body.includes('\n')) {
    const nonEmptyLines = body.split('\n').map((l) => l.trim()).filter(Boolean);
    if (nonEmptyLines.length > 1) return null;
  }

  // 1. Explicit numbered index (`approve 1`, `cancel #2`, `#1 approve`, `2 cancel`)
  let m = EXPLICIT_APPROVE_INDEX_RE.exec(body) ?? INDEX_FIRST_APPROVE_RE.exec(body);
  if (m) return { kind: 'approve', index: parseInt(m[1], 10) };

  m = EXPLICIT_REJECT_INDEX_RE.exec(body) ?? INDEX_FIRST_REJECT_RE.exec(body);
  if (m) return { kind: 'reject', index: parseInt(m[1], 10) };

  // 2. Explicit `cf_...` ref
  m = APPROVE_REF_RE.exec(body);
  if (m) return { kind: 'approve', confirmationRef: m[1].toLowerCase() };

  m = REJECT_REF_RE.exec(body);
  if (m) return { kind: 'reject', confirmationRef: m[1].toLowerCase() };

  // 3. Bare crisp approval / rejection (guard against modification caveats on approve!)
  if (EXPLICIT_APPROVE_BARE_RE.test(body) && !MODIFICATION_CAVEAT_RE.test(body)) {
    return { kind: 'approve' };
  }
  if (EXPLICIT_REJECT_BARE_RE.test(body)) {
    return { kind: 'reject' };
  }

  // 4. Explicit approval/rejection naming a specific target (`approve the gmail email`, `cancel the slack post`)
  m = APPROVE_TARGET_RE.exec(body);
  if (m) {
    const hint = m[1].trim();
    if (hint && !/^(?:it|that|this)$/i.test(hint) && !MODIFICATION_CAVEAT_RE.test(hint) && !hint.includes('?')) {
      return { kind: 'approve', targetHint: hint };
    }
  }
  m = REJECT_TARGET_RE.exec(body);
  if (m) {
    const hint = m[1].trim();
    if (hint && !/^(?:it|that|this)$/i.test(hint) && !hint.includes('?')) {
      return { kind: 'reject', targetHint: hint };
    }
  }

  // 5. Direct reply to a Digby approval notification allows shorter `"yes"` / `"no"`
  const replyTo = String(opts.replyToText ?? '').trim();
  if (replyTo && APPROVAL_ALERT_REPLY_RE.test(replyTo)) {
    if (REPLY_APPROVAL_SHORT_YES_RE.test(body) && !MODIFICATION_CAVEAT_RE.test(body)) {
      return { kind: 'approve' };
    }
    if (REPLY_APPROVAL_SHORT_NO_RE.test(body)) {
      return { kind: 'reject' };
    }
  }

  return null;
}

// ── Parent-job steering directive detection (general linguistic + structural) ─

const POLITE_PREFIX_RE = /^(?:(?:hey(?:\s+digby)?|digby|please|pls|can you|could you|would you|actually|wait|hold on)[,.\s]+)+/i;

const DIRECT_STEERING_OPENER_RE =
  /^(?:move|reschedule|push|delay|bump|shift|hold\s+off(?:\s+on)?|pause|stop|cancel|change|update|switch|make|shorten|trim|expand|rewrite|tweak|adjust|modify|fix|drop|remove|add|keep|only\s+(?:email|send|message|text|invite|include|notify|cc|reply|ping|post|run|do|update|book|share)|don'?t\s+(?:send|email|post|include|invite|cc|book|schedule|run|do|mention)|do\s+not\s+(?:send|email|post|include|invite|cc|book|schedule|run|do|mention)|instead\b|scratch\s+that\b|never ?mind\b)/i;

const ANAPHORIC_REFERENT_RE =
  /\b(that|it|this|that one|the draft|the email|the mail|the message|the reply|the invite|the event|the meeting|the call|the schedule|the reminder|the post|the task|the job|the run|the report|the summary|the deck|the doc|the document|the plan|the note|the booking|the subject|the recipients?|the tone|the time|the date|the second|the first|the last)\b/i;

const ONLY_SCOPE_MODIFIER_RE =
  /^only\s+(?:email|send(?:\s+(?:it|that))?\s+to|message|text|invite|include|notify|cc|reply\s+to|ping|post\s+to|share\s+with)\s+\S+/i;

const FRESH_STANDALONE_QUESTION_RE =
  /^(?:what|who|where|when|why|how|tell me|explain|define|summarize|summarise|write me|give me|list|compare|search|look up|find)\b/i;

/**
 * Dynamic, general detector for whether an inbound message is a job-steering /
 * continuation directive (rather than a fresh unrelated question or command).
 * Combines reply-to notification linkage with general deictic/modification
 * intent structure.
 */
export function isParentJobSteeringDirective(
  rawText: string,
  opts: { channel?: OwnerSteeringChannel; replyToText?: string } = {},
): boolean {
  const { body } = extractSteeringBody(rawText, opts.channel ?? 'telegram');
  if (!body || body.length > 600) return false;
  if (SLASH_OR_PAIR_CMD_RE.test(body)) return false;

  // Signal 1: Direct reply to a Digby job notification / alert message.
  const replyTo = String(opts.replyToText ?? '').trim();
  if (replyTo && DIGBY_JOB_ALERT_REPLY_RE.test(replyTo)) {
    return true;
  }

  const stripped = body.replace(POLITE_PREFIX_RE, '').trim();
  if (!stripped) return false;

  // Standalone informational questions without a steering verb + referent never hijack.
  if (FRESH_STANDALONE_QUESTION_RE.test(stripped) && !DIRECT_STEERING_OPENER_RE.test(stripped)) {
    return false;
  }

  // Signal 2a: Explicit scope-narrowing directive ("only email Alex", "only invite Sam").
  if (ONLY_SCOPE_MODIFIER_RE.test(stripped)) return true;

  // Signal 2b: Explicit modification / control opener paired with an anaphoric or job referent
  // ("move that to Thursday", "change that to 9am", "make it shorter", "hold off on that",
  // "actually send it to Sam instead", "don't include Bob on that email").
  if (DIRECT_STEERING_OPENER_RE.test(stripped) && ANAPHORIC_REFERENT_RE.test(stripped)) {
    return true;
  }

  // Signal 2c: "actually ..." / "instead ..." with a clear change target (even if polite prefix stripped "actually")
  if (/^(?:actually|instead)[,\s]+/i.test(body) && (DIRECT_STEERING_OPENER_RE.test(stripped) || ANAPHORIC_REFERENT_RE.test(stripped))) {
    return true;
  }

  // Signal 2d: Caveated approval / modification ("looks good, but move it to Thursday", "yes, except only email Alex")
  const caveat = /^(?:[^.?!]{1,50}?)[,\s]+(?:but|except)\s+([\s\S]+)$/i.exec(body);
  if (caveat) {
    const tail = caveat[1].replace(POLITE_PREFIX_RE, '').trim();
    if (ONLY_SCOPE_MODIFIER_RE.test(tail) || (DIRECT_STEERING_OPENER_RE.test(tail) && ANAPHORIC_REFERENT_RE.test(tail))) {
      return true;
    }
  }

  return false;
}

// ── Token matching & clean human-facing formatting ───────────────────────────

const STOP_WORDS = new Set([
  'the', 'a', 'an', 'to', 'for', 'of', 'on', 'in', 'at', 'by', 'with', 'from', 'and', 'or',
  'it', 'that', 'this', 'my', 'your', 'me', 'please', 'thanks', 'chat', 'new', 'telegram',
  'slack', 'whatsapp', 'email', 'direct', 'message', 'approve', 'confirm', 'cancel', 'reject',
]);

function significantTokens(text: string): string[] {
  return String(text ?? '')
    .toLowerCase()
    .replace(/[^a-z0-9@._-]+/g, ' ')
    .split(/\s+/)
    .filter((w) => w.length >= 2 && !STOP_WORDS.has(w));
}

function summarizePendingItem(row: PendingConfirmationRow): string {
  const rawArgs = row.args && typeof row.args === 'object' && !Array.isArray(row.args)
    ? (row.args as Record<string, unknown>)
    : {};
  const preview = buildApprovalPreview(row.tool, rawArgs);
  const base = preview.whatChanges || String(row.summary || row.tool).trim();
  const who = preview.who && !base.toLowerCase().includes(preview.who.toLowerCase()) ? ` (${preview.who})` : '';
  const where = preview.where && !base.toLowerCase().includes(preview.where.toLowerCase()) ? ` · ${preview.where}` : '';
  return stripRawUuids(`${base}${who}${where}`).replace(/\s+/g, ' ').trim().slice(0, 160);
}

/** Never leak raw 36-char UUIDs or `cf_<uuid>` / `oq_<uuid>` plumbing in human replies. */
function stripRawUuids(text: string): string {
  return String(text ?? '')
    .replace(/\b(?:cf_|oq_)?[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\b/gi, '')
    .replace(/\s{2,}/g, ' ')
    .trim();
}

function sanitizeChannelReply(text: string): string {
  return redactOutboundSecrets(stripRawUuids(text)).text.trim();
}

function formatPendingApprovalList(rows: PendingConfirmationRow[], intro?: string): string {
  const shown = rows.slice(0, MAX_CONFIRMATION_LIST_ITEMS);
  const header = intro ?? (
    shown.length === 1
      ? 'You have 1 pending approval:'
      : `You have ${rows.length} pending approvals — reply with a number so I know which one you mean:`
  );
  const lines = shown.map((r, i) => `${i + 1}. ${summarizePendingItem(r)}`);
  const overflow = rows.length > shown.length ? `\n…and ${rows.length - shown.length} more in Digby.` : '';
  const footer = shown.length === 1
    ? 'Reply "approve 1" or "cancel 1".'
    : 'For example: "approve 1" or "cancel 2".';
  return sanitizeChannelReply(`${header}\n${lines.join('\n')}${overflow}\n\n${footer}`);
}

function matchPendingByHint(rows: PendingConfirmationRow[], hint: string): PendingConfirmationRow | null {
  const hintTokens = significantTokens(hint);
  if (!hintTokens.length) return null;
  let best: PendingConfirmationRow | null = null;
  let bestScore = 0;
  let tied = false;

  for (const row of rows) {
    const rawArgs = row.args && typeof row.args === 'object' && !Array.isArray(row.args)
      ? (row.args as Record<string, unknown>)
      : {};
    const preview = buildApprovalPreview(row.tool, rawArgs);
    const haystack = `${row.summary} ${row.tool} ${preview.where} ${preview.who ?? ''} ${preview.whatChanges}`.toLowerCase();
    let score = 0;
    for (const tok of hintTokens) {
      if (haystack.includes(tok)) score += 1;
    }
    if (score > bestScore) {
      bestScore = score;
      best = row;
      tied = false;
    } else if (score > 0 && score === bestScore) {
      tied = true;
    }
  }
  if (bestScore === 0 || tied) return null;
  return best;
}

const GENERIC_CHAT_TITLES = new Set([
  'chat',
  'new chat',
  'untitled',
  'untitled chat',
  'telegram chat',
  'slack · direct message',
  'discord · direct message',
  'direct message',
  'email',
]);

function normalizeTitleForMatch(title: string): string {
  return String(title ?? '')
    .replace(/^(?:Telegram|Slack|WhatsApp|Discord|Email|iMessage)\s*·\s*/i, '')
    .replace(/\s+/g, ' ')
    .trim();
}

function matchChatByTitleInText(
  candidates: SteeringChatCandidate[],
  text: string,
): SteeringChatCandidate | null {
  const hay = String(text ?? '').toLowerCase();
  if (!hay.trim()) return null;

  // 1. Exact distinctive title substring match (strongest signal, e.g. `"Deeper findings are ready in \"Q4 Launch Plan\""`)
  const exactHits: SteeringChatCandidate[] = [];
  for (const c of candidates) {
    const norm = normalizeTitleForMatch(c.title).toLowerCase();
    if (norm.length >= 4 && !GENERIC_CHAT_TITLES.has(norm) && hay.includes(norm)) {
      exactHits.push(c);
    }
  }
  if (exactHits.length === 1) return exactHits[0];
  if (exactHits.length > 1) return null;

  // 2. Distinctive multi-token overlap (require >= 2 matching tokens or >= 1 token >= 5 chars covering >= half of title tokens)
  const hayTokens = new Set(significantTokens(hay));
  if (!hayTokens.size) return null;
  let best: SteeringChatCandidate | null = null;
  let bestScore = 0;
  let tied = false;

  for (const c of candidates) {
    const norm = normalizeTitleForMatch(c.title);
    if (GENERIC_CHAT_TITLES.has(norm.toLowerCase())) continue;
    const titleTokens = significantTokens(norm);
    if (!titleTokens.length) continue;
    let hits = 0;
    for (const t of titleTokens) {
      if (hayTokens.has(t)) hits += 1;
    }
    const strongEnough = hits >= 2 || (hits === 1 && titleTokens.length === 1 && titleTokens[0].length >= 5);
    if (!strongEnough) continue;
    if (hits > bestScore) {
      bestScore = hits;
      best = c;
      tied = false;
    } else if (hits === bestScore) {
      tied = true;
    }
  }
  return tied ? null : best;
}

/** Crisp human-facing attribution prefix when a cross-channel message steers a parent chat. */
export function formatOwnerSteeringAttribution(title: string): string {
  const clean = stripRawUuids(String(title ?? '').replace(/\s+/g, ' ').trim()).slice(0, 80);
  return clean ? `Steered "${clean}":` : 'Steered your recent chat:';
}

// ── Default runtime deps (lazy-imported so pure tests never pull config/env) ─

async function defaultIsAdultUser(userId: string): Promise<boolean> {
  try {
    const prisma = (await import('../../../config/database')).default;
    if (typeof (prisma as any)?.user?.findUnique !== 'function') return false;
    const row = await prisma.user.findUnique({ where: { id: userId }, select: { isChild: true } });
    return row !== null && row.isChild === false;
  } catch {
    return false; // fail-closed
  }
}

async function defaultListPendingConfirmations(userId: string): Promise<PendingConfirmationRow[]> {
  try {
    const prisma = (await import('../../../config/database')).default;
    if (typeof (prisma as any)?.pendingConfirmation?.findMany !== 'function') return [];
    const { listPendingConfirmationsForUser } = await import('../platform/pending-confirmations');
    const rows = await listPendingConfirmationsForUser(userId);
    return Array.isArray(rows) ? (rows as PendingConfirmationRow[]) : [];
  } catch {
    return [];
  }
}

async function defaultIsGhostChat(chatId: string): Promise<boolean> {
  if (!chatId) return false;
  try {
    const prisma = (await import('../../../config/database')).default;
    if (typeof (prisma as any)?.crossModelChat?.findUnique !== 'function') return false;
    const row = await prisma.crossModelChat.findUnique({ where: { id: chatId }, select: { ghostMode: true } });
    return row?.ghostMode === true;
  } catch {
    return true; // fail-closed: if we cannot verify a chat isn't ghost, do not expose it externally
  }
}

async function defaultConfirmAction(userId: string, confirmationId: string) {
  const { confirmPendingConfirmationForOwner } = await import('../confirmations.controller');
  return confirmPendingConfirmationForOwner(userId, confirmationId, { ownerBrowser: false });
}

async function defaultCancelAction(userId: string, confirmationId: string) {
  const { cancelPendingConfirmationForOwner } = await import('../confirmations.controller');
  return cancelPendingConfirmationForOwner(userId, confirmationId);
}

/**
 * Load recent (<= 6h) non-archived, non-ghost, exclusively owner-owned private
 * chats. Strictly excludes shared chats (`ChatMember`), shared-project chats
 * (`ProjectMember` with other users), named/team agent chats (`namedAgentId`),
 * and group inbound threads. Fail-closed on privacy-check DB errors.
 */
async function defaultListRecentPrivateOwnerChats(
  userId: string,
  since: Date,
): Promise<SteeringChatCandidate[]> {
  const prisma = (await import('../../../config/database')).default;
  if (typeof (prisma as any)?.crossModelChat?.findMany !== 'function') return [];

  let rows: any[];
  try {
    rows = await prisma.crossModelChat.findMany({
      where: {
        userId,
        archivedAt: null,
        ghostMode: false,
        updatedAt: { gte: since },
      },
      orderBy: { updatedAt: 'desc' },
      take: 15,
      select: {
        id: true,
        userId: true,
        title: true,
        updatedAt: true,
        ghostMode: true,
        archivedAt: true,
        isSupervisor: true,
        isProjectSupervisor: true,
        namedAgentId: true,
        projectId: true,
      },
    });
  } catch {
    return [];
  }

  // Filter strictly in-memory too (guards minimal test doubles whose where-clause may be partial).
  const base = rows.filter((c: any) => {
    if (!c || c.userId !== userId) return false;
    if (c.ghostMode === true) return false;
    if (c.archivedAt != null) return false;
    if (c.namedAgentId != null) return false; // named / team / channel agents
    if (c.isShared === true || c.isGroup === true) return false;
    if (typeof c.memberCount === 'number' && c.memberCount > 0) return false;
    const upd = c.updatedAt instanceof Date ? c.updatedAt.getTime() : new Date(c.updatedAt).getTime();
    if (!Number.isFinite(upd) || upd < since.getTime()) return false;
    return true;
  });
  if (!base.length) return [];

  const chatIds = base.map((c: any) => String(c.id));
  const sharedChatIds = new Set<string>();

  // 1. Live shared conversations (`ChatMember`): fail-closed on DB read errors.
  if (typeof (prisma as any)?.chatMember?.findMany === 'function') {
    try {
      const members = await prisma.chatMember.findMany({
        where: { chatId: { in: chatIds } },
        select: { chatId: true },
      });
      for (const m of members) sharedChatIds.add(String(m.chatId));
    } catch {
      return []; // fail-closed: never risk crossing a shared-chat fence
    }
  }

  // 2. Shared projects (`ProjectMember` with another user): fail-closed on DB read errors.
  const projectIds = Array.from(
    new Set(base.map((c: any) => c.projectId).filter((id: unknown): id is string => typeof id === 'string' && id.length > 0)),
  );
  const sharedProjectIds = new Set<string>();
  if (projectIds.length && typeof (prisma as any)?.projectMember?.findMany === 'function') {
    try {
      const pMembers = await prisma.projectMember.findMany({
        where: { projectId: { in: projectIds } },
        select: { projectId: true, userId: true },
      });
      for (const pm of pMembers) {
        if (pm.userId !== userId) sharedProjectIds.add(String(pm.projectId));
      }
    } catch {
      return []; // fail-closed
    }
  }

  // 3. Non-private / group / third-party inbound threads (group iMessage, third-party
  //    iMessage contacts, Telegram groups/supergroups/channels, Slack channels, Discord guilds).
  const groupThreadChatIds = new Set<string>();
  if (typeof (prisma as any)?.inboundThread?.findMany === 'function') {
    try {
      const threads = await prisma.inboundThread.findMany({
        where: { chatId: { in: chatIds } },
        select: { chatId: true, channel: true, externalThreadId: true },
      });
      for (const t of threads) {
        const ext = String(t.externalThreadId ?? '');
        const isNonPrivateThread =
          ext.startsWith('group:') ||
          t.channel === 'imessage' ||
          (t.channel === 'telegram' && ext.startsWith('-')) ||
          (t.channel === 'discord' && !ext.startsWith('dm:')) ||
          (t.channel === 'slack' && /^[^:]+:[^D]/i.test(ext));
        if (isNonPrivateThread) {
          groupThreadChatIds.add(String(t.chatId));
        }
      }
    } catch {
      return []; // fail-closed
    }
  }

  return base
    .filter(
      (c: any) =>
        !sharedChatIds.has(String(c.id)) &&
        !(c.projectId && sharedProjectIds.has(String(c.projectId))) &&
        !groupThreadChatIds.has(String(c.id)),
    )
    .map((c: any) => ({
      id: String(c.id),
      userId: String(c.userId),
      title: String(c.title ?? ''),
      updatedAt: c.updatedAt instanceof Date ? c.updatedAt : new Date(c.updatedAt),
      ghostMode: false,
      archivedAt: null,
      isSupervisor: c.isSupervisor === true,
      isProjectSupervisor: c.isProjectSupervisor === true,
      namedAgentId: null,
      projectId: c.projectId ?? null,
    }));
}

// ── A. Pending-Approval Quick Steering ───────────────────────────────────────

/**
 * Attempt to handle a verified private-owner approval or cancellation reply
 * against recent (< 24h), live, non-expired `PendingConfirmation` rows.
 *
 * Returns `{ handled: false }` whenever the sender fails the privacy fence,
 * the message is not an explicit approval/rejection, or no recent pending
 * confirmations exist (so normal chat and parent-job steering proceed untouched).
 */
export async function tryHandleOwnerConfirmationSteering(
  input: {
    ctx: OwnerSteeringContext;
    text: string;
    replyToText?: string;
  },
  deps: OwnerSteeringDeps = {},
): Promise<ConfirmationSteeringResult> {
  // 1. Strict privacy fence FIRST.
  if (!isPrivateVerifiedOwnerChannel(input.ctx)) return { handled: false };

  // 2. Parse explicit approval/rejection intent before touching DB.
  const intent = parseConfirmationSteeringIntent(input.text, {
    channel: input.ctx.channel,
    replyToText: input.replyToText,
  });
  if (!intent) return { handled: false };

  // 3. Defense-in-depth adult check (fail-closed).
  const isAdult = deps.isAdultUser ?? defaultIsAdultUser;
  if (!(await isAdult(input.ctx.userId).catch(() => false))) return { handled: false };

  const nowMs = (deps.now ?? Date.now)();
  const listPending = deps.listPendingConfirmations ?? defaultListPendingConfirmations;
  const isGhost = deps.isGhostChat ?? defaultIsGhostChat;

  const allPending = await listPending(input.ctx.userId).catch(() => [] as PendingConfirmationRow[]);
  const liveCandidates = allPending
    .filter((row) => {
      if (!row || row.userId !== input.ctx.userId || row.status !== 'pending') return false;
      const createdMs = row.createdAt instanceof Date ? row.createdAt.getTime() : new Date(row.createdAt).getTime();
      const expiresMs = row.expiresAt instanceof Date ? row.expiresAt.getTime() : new Date(row.expiresAt).getTime();
      if (!Number.isFinite(createdMs) || !Number.isFinite(expiresMs)) return false;
      if (expiresMs <= nowMs) return false;
      if (nowMs - createdMs > PENDING_CONFIRMATION_STEERING_WINDOW_MS) return false;
      return true;
    })
    .sort((a, b) => new Date(b.createdAt).getTime() - new Date(a.createdAt).getTime());

  // Never expose or approve confirmations originating from a ghost chat over an external channel.
  const recent: PendingConfirmationRow[] = [];
  for (const row of liveCandidates) {
    if (await isGhost(row.chatId).catch(() => true)) continue;
    recent.push(row);
  }

  // Nothing pending → never hijack normal conversation.
  if (!recent.length) return { handled: false };

  // 4. Target selection (never guesses when ambiguous!).
  let target: PendingConfirmationRow | null = null;
  const { subjectHint } = extractSteeringBody(input.text, input.ctx.channel);

  if (typeof intent.index === 'number') {
    if (intent.index >= 1 && intent.index <= recent.length) {
      target = recent[intent.index - 1];
    } else {
      return {
        handled: true,
        action: 'disambiguate',
        reply: formatPendingApprovalList(
          recent,
          `There is no #${intent.index} right now. Here ${recent.length === 1 ? 'is your pending approval' : `are your ${recent.length} pending approvals`}:`,
        ),
      };
    }
  } else if (intent.confirmationRef) {
    const refNorm = intent.confirmationRef.toLowerCase();
    const matches = recent.filter((r) => r.id.toLowerCase().startsWith(refNorm));
    if (matches.length === 1) {
      target = matches[0];
    } else {
      return {
        handled: true,
        action: 'disambiguate',
        reply: formatPendingApprovalList(recent, 'I could not match that approval uniquely. Pick a number:'),
      };
    }
  } else if (intent.targetHint) {
    target = matchPendingByHint(recent, intent.targetHint);
    if (!target) {
      return {
        handled: true,
        action: 'disambiguate',
        reply: formatPendingApprovalList(recent, 'I could not tell which pending approval you meant. Pick a number:'),
      };
    }
  } else if (recent.length === 1) {
    target = recent[0];
  } else {
    // >1 pending confirmations with no explicit index/ref/targetHint:
    // try unambiguous reply-to or email-subject match; otherwise NEVER guess.
    const disambigHint = [input.replyToText, subjectHint].filter(Boolean).join(' ');
    target = disambigHint ? matchPendingByHint(recent, disambigHint) : null;
    if (!target) {
      return {
        handled: true,
        action: 'disambiguate',
        reply: formatPendingApprovalList(recent),
      };
    }
  }

  const label = summarizePendingItem(target);

  // 5. Execute through THE SAME path as the Inbox.
  if (intent.kind === 'reject') {
    const cancelFn = deps.cancelAction ?? defaultCancelAction;
    const res = await cancelFn(input.ctx.userId, target.id);
    if (res.status === 'ok') {
      return {
        handled: true,
        action: 'cancelled',
        confirmationId: target.id,
        chatId: target.chatId,
        reply: sanitizeChannelReply(`Cancelled: ${label}.`),
      };
    }
    return {
      handled: true,
      action: 'error',
      confirmationId: target.id,
      chatId: target.chatId,
      reply: sanitizeChannelReply(
        res.status === 'already_resolved'
          ? 'That approval was already handled.'
          : 'That approval is no longer pending.',
      ),
    };
  }

  const confirmFn = deps.confirmAction ?? defaultConfirmAction;
  const res = await confirmFn(input.ctx.userId, target.id);
  if (res.status === 'ok') {
    const receiptLine = res.receipt?.url
      ? `\n${res.receipt.label || 'Receipt'}: ${res.receipt.url}`
      : res.receipt?.label
        ? ` (${res.receipt.label})`
        : '';
    return {
      handled: true,
      action: 'approved',
      confirmationId: target.id,
      chatId: target.chatId,
      ...(res.receipt ? { receipt: res.receipt } : {}),
      reply: sanitizeChannelReply(`Approved and done: ${label}.${receiptLine}`),
    };
  }
  if (res.status === 'moot') {
    return {
      handled: true,
      action: 'approved',
      confirmationId: target.id,
      chatId: target.chatId,
      reply: sanitizeChannelReply(`Already done — ${label} was already in that state, so nothing needed to run.`),
    };
  }
  if (res.status === 'expired') {
    return {
      handled: true,
      action: 'error',
      confirmationId: target.id,
      chatId: target.chatId,
      reply: sanitizeChannelReply(`That approval expired before it could run (${label}). Ask me in chat to stage it again.`),
    };
  }
  if (res.status === 'already_resolved' || res.status === 'not_found') {
    return {
      handled: true,
      action: 'error',
      confirmationId: target.id,
      chatId: target.chatId,
      reply: sanitizeChannelReply('That approval was already handled.'),
    };
  }
  const cleanErr = sanitizeChannelReply(String(res.error || 'unknown error')).slice(0, 220);
  return {
    handled: true,
    action: 'error',
    confirmationId: target.id,
    chatId: target.chatId,
    reply: sanitizeChannelReply(`Could not complete "${label}": ${cleanErr}`),
  };
}

// ── B. Active Parent Job / Commitment Steering ───────────────────────────────

/**
 * Resolve an unambiguous recent private owner chat (`chatId`, `title`) when a
 * verified owner sends an explicit steering/continuation directive (or replies
 * directly to a Digby alert/notification) from a private DM/email.
 *
 * Returns `null` when:
 *   - sender fails the privacy fence or adult check;
 *   - message is `/new`, `/reset`, `pair`, or a fresh unrelated question;
 *   - the current inbound thread already has active context AND the message
 *     does not explicitly reference a different recent chat;
 *   - no unambiguous recent non-ghost, non-shared private owner chat exists.
 */
export async function resolveOwnerSteeringTarget(
  input: {
    ctx: OwnerSteeringContext;
    text: string;
    replyToText?: string;
    currentThreadChatId?: string | null;
    currentThreadHasActiveContext?: boolean;
  },
  deps: OwnerSteeringDeps = {},
): Promise<ParentSteeringTarget | null> {
  // 1. Strict privacy fence FIRST.
  if (!isPrivateVerifiedOwnerChannel(input.ctx)) return null;

  const { body, subjectHint } = extractSteeringBody(input.text, input.ctx.channel);
  if (!body || SLASH_OR_PAIR_CMD_RE.test(body)) return null;

  const isDirective = isParentJobSteeringDirective(input.text, {
    channel: input.ctx.channel,
    replyToText: input.replyToText,
  });
  const replyToTrimmed = String(input.replyToText ?? '').trim();
  const isJobAlertReply = Boolean(replyToTrimmed && DIGBY_JOB_ALERT_REPLY_RE.test(replyToTrimmed));
  const isEmailReply = input.ctx.channel === 'email' && /^Subject:\s*re\s*:/i.test(String(input.text ?? '').trim());
  const hasExplicitRefContext = isJobAlertReply || (Boolean(subjectHint?.trim()) && (isDirective || isEmailReply));

  // Fresh unrelated questions with no alert reply-to / reply-subject reference never trigger steering.
  if (!isDirective && !hasExplicitRefContext) return null;

  // 2. Defense-in-depth adult check (fail-closed).
  const isAdult = deps.isAdultUser ?? defaultIsAdultUser;
  if (!(await isAdult(input.ctx.userId).catch(() => false))) return null;

  const nowMs = (deps.now ?? Date.now)();
  const since = new Date(nowMs - PARENT_JOB_STEERING_WINDOW_MS);
  const listRecentChats = deps.listRecentPrivateOwnerChats ?? defaultListRecentPrivateOwnerChats;
  const rawCandidates = await listRecentChats(input.ctx.userId, since).catch(() => [] as SteeringChatCandidate[]);

  // Re-apply core safety filter even when custom deps are injected.
  const candidates = rawCandidates.filter((c) => {
    if (!c || c.userId !== input.ctx.userId) return false;
    if (c.ghostMode === true || c.archivedAt != null || c.namedAgentId != null) return false;
    if (c.isShared === true || c.isGroup === true) return false;
    if (typeof c.memberCount === 'number' && c.memberCount > 0) return false;
    if (input.currentThreadChatId && c.id === input.currentThreadChatId) return false;
    const upd = c.updatedAt instanceof Date ? c.updatedAt.getTime() : new Date(c.updatedAt).getTime();
    return Number.isFinite(upd) && upd >= since.getTime();
  });

  if (!candidates.length) return null;

  // 3. Explicit reply-to / email subject title match (only when replying to a job alert, email reply, or steering directive).
  const refText = [isJobAlertReply || isDirective ? replyToTrimmed : '', isDirective || isEmailReply ? subjectHint : '']
    .filter(Boolean)
    .join('\n');
  if (refText) {
    const byReply = matchChatByTitleInText(candidates, refText);
    if (byReply) {
      return { chatId: byReply.id, title: byReply.title, reason: 'reply_to_match' };
    }
  }

  // If the message wasn't a steering directive itself and didn't match a chat via reply-to/subject, stop now.
  if (!isDirective) return null;

  // 4. Explicit title mention inside the user's directive ("move the Q4 Launch deck to Thursday").
  const byTitle = matchChatByTitleInText(candidates, body);
  if (byTitle) {
    return { chatId: byTitle.id, title: byTitle.title, reason: 'title_match' };
  }

  // 5. If the current inbound thread already has active context and the message
  //    didn't explicitly name a different chat, stay in the current thread!
  if (input.currentThreadHasActiveContext) return null;

  // Exclude background supervisor chats from unnamed implicit steering so periodic
  // supervisor wakes never hijack a user's casual steering reply or create false ambiguity.
  const userJobCandidates = candidates.filter((c) => !c.isSupervisor && !c.isProjectSupervisor);
  if (!userJobCandidates.length) return null;

  // 6. Structural anchor: if exactly ONE eligible recent chat has a live pending confirmation, steer THAT job.
  const listPending = deps.listPendingConfirmations ?? defaultListPendingConfirmations;
  const pendingRows = await listPending(input.ctx.userId).catch(() => [] as PendingConfirmationRow[]);
  const candidateById = new Map(userJobCandidates.map((c) => [c.id, c]));
  const pendingChatIds = new Set<string>();
  for (const row of pendingRows) {
    if (!row || row.userId !== input.ctx.userId || row.status !== 'pending') continue;
    const expiresMs = row.expiresAt instanceof Date ? row.expiresAt.getTime() : new Date(row.expiresAt).getTime();
    const createdMs = row.createdAt instanceof Date ? row.createdAt.getTime() : new Date(row.createdAt).getTime();
    if (!Number.isFinite(expiresMs) || expiresMs <= nowMs) continue;
    if (!Number.isFinite(createdMs) || nowMs - createdMs > PENDING_CONFIRMATION_STEERING_WINDOW_MS) continue;
    if (candidateById.has(row.chatId)) pendingChatIds.add(row.chatId);
  }
  if (pendingChatIds.size === 1) {
    const chat = candidateById.get(Array.from(pendingChatIds)[0])!;
    return { chatId: chat.id, title: chat.title, reason: 'pending_confirmation' };
  }

  // 7. Unambiguous sole recent private owner chat within the last 6 hours.
  if (userJobCandidates.length === 1) {
    return {
      chatId: userJobCandidates[0].id,
      title: userJobCandidates[0].title,
      reason: 'sole_recent_chat',
    };
  }

  // Multiple recent active chats with no disambiguating signal → fail closed, never guess.
  return null;
}

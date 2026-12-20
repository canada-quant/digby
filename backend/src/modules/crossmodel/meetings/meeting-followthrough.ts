/**
 * Phase 1D (G08) — Meeting Follow-Through Pipeline:
 * turns extracted meeting action items and decisions into tracked open-loop
 * commitments in Digby's findings ledger and (optionally) stages ONE bounded,
 * strictly DRAFT-ONLY follow-up email.
 *
 * SAFETY INVARIANTS:
 *   1. Idempotent on NamedAgentFinding(agentId, key): re-running finalize never
 *      duplicates findings and never reopens a finding the owner marked done or
 *      dismissed.
 *   2. Strictly DRAFT-ONLY — NEVER sends an email automatically from an
 *      unattended meeting-finalize run. Modeled directly on proactive-actions.ts:
 *      evaluates owner/agent approval rules on the would-be send (ask → staged
 *      approval card, handoff/deny → handoff envelope), hands Microsoft 365
 *      drafts over with compose links (machine runs never write to Microsoft),
 *      and gates Gmail drafts through gateIntegrationWrite('gmail_create_draft').
 *      Capped at 1 draft per meeting.
 *   3. Real recipients only: extracts valid emails from meeting.participants
 *      (excluding owner addresses), falling back to the owner's own email when
 *      external emails are unavailable — never invents or guesses addresses.
 *   4. Failure-isolated: finding upserts and draft staging are each wrapped in
 *      try/catch so errors NEVER block meeting summary posting.
 */

import { createHash } from 'crypto';
import prisma from '../../../config/database';
import logger from '../../../utils/logger';
import {
  buildHandoffEnvelope,
  evaluateActionRules,
  gateIntegrationWrite,
  stageRuleConfirmation,
  summarizeRuleGovernedCall,
  type RuleGateContext,
} from '../action-rules/action-gate';
import { normalizeAssistantToolGroups } from '../assistants/assistant-tools';
import { PROACTIVE_LIMITS, type ProactiveProvider } from '../named-agents/proactive/proactive-limits';
import { addressesIn, sourceAvailability } from '../named-agents/proactive/proactive-sources';
import { redactOutboundSecrets } from '../../digby/platform/secret-scan';
import { ownerFirstName } from './meeting-answer';
import { itemKey, type ActionItem } from './meeting-extract';
import { MEETING_PLATFORM_LABEL, type MeetingPlatform } from './meeting-shared';
import type { MeetingSummary } from './meeting-summary';

export const MEETING_FINDING_SOURCE = 'meeting';
export const MAX_MEETING_FOLLOWTHROUGH_ITEMS = 30;
export const MAX_MEETING_DRAFT_RECIPIENTS = 10;
export const MAX_MEETING_ASANA_TASKS = 10;

const EMAIL_EXACT_RE = /^[^\s@<>(),;:"]+@[^\s@<>(),;:"]+\.[^\s@<>(),;:"]+$/;

const DRAFTS_LINK: Record<ProactiveProvider, string> = {
  google: 'https://mail.google.com/mail/u/0/#drafts',
  microsoft: 'https://outlook.office.com/mail/drafts',
};

const PROVIDER_LABEL: Record<ProactiveProvider, string> = {
  google: 'Gmail',
  microsoft: 'Outlook',
};

const cleanLine = (s: unknown, max: number): string =>
  String(s ?? '').replace(/[\u0000-\u001f\u007f\u2028\u2029]+/g, ' ').replace(/\s+/g, ' ').trim().slice(0, max);

const mdEscape = (s: string): string => s.replace(/([*_`#\[\]])/g, '\\$1');

export interface MeetingActionItemInput {
  text: string;
  owner: string | null;
  due?: string | null;
  seq?: number | null;
}

export interface MeetingRecipients {
  to: string[];
  externalEmails: string[];
  source: 'participants' | 'owner_fallback' | 'none';
}

export type MeetingDraftState = 'saved' | 'approval' | 'handoff' | 'ready_to_paste' | 'failed' | 'skipped';

export interface MeetingFollowUpDraftOutcome {
  state: MeetingDraftState;
  provider: ProactiveProvider | null;
  to: string[];
  recipientSource: MeetingRecipients['source'];
  subject: string;
  body: string;
  confirmationId?: string;
  draftId?: string;
  link?: string;
  links?: Record<string, string>;
  reason?: string;
  rule?: string;
}

export interface UpsertedMeetingFinding {
  id: string;
  key: string;
  title: string;
  owner: string | null;
  dueAt: Date | null;
}

export type MeetingAsanaTaskState = 'created' | 'approval' | 'handoff' | 'skipped' | 'failed';

export interface MeetingAsanaTaskPayload {
  name: string;
  notes: string;
  workspace?: string;
  project?: string;
  dueOn?: string;
}

export interface MeetingAsanaTaskOutcome {
  itemKey: string;
  idempotencyKey: string;
  state: MeetingAsanaTaskState;
  deduped?: boolean;
  payload: MeetingAsanaTaskPayload;
  confirmationId?: string;
  taskId?: string;
  link?: string;
  reason?: string;
  rule?: string;
}

export interface MeetingAsanaFollowThroughOutcome {
  connected: boolean;
  workspace?: string;
  project?: string;
  tasks: MeetingAsanaTaskOutcome[];
  createdCount: number;
  stagedCount: number;
  handoffCount: number;
  skippedCount: number;
  dedupedCount: number;
}

export interface MeetingFollowThroughInput {
  meeting: {
    id: string;
    ownerId: string;
    agentId: string;
    chatId: string | null;
    platform: MeetingPlatform;
    title: string;
    participants: unknown;
    joinedAt?: Date | null;
    endedAt?: Date | null;
  };
  agent: {
    name: string;
    homeChatId: string | null;
    toolGroups?: unknown;
  };
  owner: {
    email: string | null;
    firstName?: string | null;
    name?: string | null;
  };
  summary: MeetingSummary;
  /** Optional raw action items (from meeting row) used to inherit any `due` field if dropped during summary rewrite. */
  rawActionItems?: readonly ActionItem[];
  /**
   * True ONLY when invoked from a live human-attended turn (defaults to false / unattended).
   * Unattended meeting finalizations strictly stage 1-tap approval cards rather than creating Asana tasks directly.
   */
  attended?: boolean;
  /** Human turn timestamp when `attended` is true. */
  userTurnAt?: Date;
  now?: Date;
}

export interface MeetingFollowThroughDeps {
  /** Connected mail providers available to this agent. */
  resolveMailProviders?: (ownerId: string, toolGroups: unknown) => Promise<ProactiveProvider[]>;
  /** Integration tool executor (draft creation on unattended runs; Asana creation ONLY on attended runs). */
  executeTool?: (
    userId: string,
    tool: string,
    args: any,
    ctx: { sessionId: string; userTurnAt?: Date; machineTriggered?: boolean },
  ) => Promise<string>;
  /** Owner's own email addresses (account + connected Google/Microsoft accounts). */
  ownerAddresses?: (ownerId: string, accountEmail: string | null) => Promise<string[]>;
  /** Whether Asana is connected and permitted by this agent's tool groups. */
  isAsanaConnected?: (ownerId: string, toolGroups: unknown) => Promise<boolean>;
  /** Optional default/first Asana workspace/project resolution (best-effort, never crashes when disconnected). */
  resolveAsanaTarget?: (ownerId: string) => Promise<{ workspace?: string; project?: string } | null>;
  /** Remote Asana idempotency check before creating a task on attended runs. */
  findExistingAsanaTask?: (ownerId: string, idempotencyKey: string) => Promise<{ taskId?: string; link?: string } | null>;
}

export interface MeetingFollowThroughResult {
  trackedCount: number;
  findings: UpsertedMeetingFinding[];
  draft: MeetingFollowUpDraftOutcome | null;
  asana?: MeetingAsanaFollowThroughOutcome | null;
  /** Non-fatal error labels recorded during isolated sub-steps (never contains content). */
  errors: string[];
}

// ── Pure helpers ─────────────────────────────────────────────────────────────

/**
 * Stable deterministic key for a meeting action item:
 * `meeting:${meetingId}:action:${sha256(owner|text).slice(0, 12)}`. Pure.
 */
export function meetingActionFindingKey(meetingId: string, owner: string | null | undefined, text: string): string {
  const normOwner = String(owner ?? '').replace(/\s+/g, ' ').trim().toLowerCase();
  const normText = String(text ?? '').replace(/\s+/g, ' ').trim().toLowerCase();
  const digest = createHash('sha256').update(`${normOwner}|${normText}`).digest('hex').slice(0, 12);
  return `meeting:${String(meetingId).slice(0, 120)}:action:${digest}`;
}

/**
 * Deterministic idempotency key embedded in Asana task notes/metadata so
 * repeated finalization or retry NEVER creates duplicate Asana tasks. Pure.
 */
export function meetingAsanaIdempotencyKey(meetingId: string, owner: string | null | undefined, text: string): string {
  const normId = String(meetingId ?? '').trim();
  const normOwner = String(owner ?? '').replace(/\s+/g, ' ').trim().toLowerCase();
  const normText = String(text ?? '').replace(/\s+/g, ' ').trim().toLowerCase();
  const digest = createHash('sha256').update(`${normId}|${normOwner}|${normText}`).digest('hex').slice(0, 16);
  return `digby-meeting:${digest}`;
}

const ASANA_ERROR_TEXT_RE = /^(?:Error\b|Asana\s+(?:is\s+not|connection|rate|service|needs))/i;

/**
 * Extract the first plausible Asana numeric GID (6–20 digits) from an MCP
 * workspaces/projects/tasks text block. Returns undefined on error/empty text. Pure.
 */
export function parseFirstAsanaGid(raw: string | null | undefined): string | undefined {
  if (typeof raw !== 'string') return undefined;
  const trimmed = raw.trim();
  if (!trimmed || ASANA_ERROR_TEXT_RE.test(trimmed)) return undefined;
  // Ignore surfaced integration error lines.
  if (/(?:needs re-authorizing|not connected|rate-limited|not configured|did not answer)/i.test(trimmed)) {
    return undefined;
  }
  const jsonGid = /"(?:gid|id)"\s*:\s*"?(\d{6,20})"?/i.exec(trimmed);
  if (jsonGid) return jsonGid[1];
  const labeledGid = /\b(?:gid|id)\s*[:=#]\s*(\d{6,20})\b/i.exec(trimmed);
  if (labeledGid) return labeledGid[1];
  const parenGid = /\((\d{6,20})\)/.exec(trimmed);
  if (parenGid) return parenGid[1];
  return undefined;
}

function parseFirstAsanaLink(raw: string | null | undefined): string | undefined {
  if (typeof raw !== 'string') return undefined;
  const m = /https:\/\/app\.asana\.com\/[^\s)"'<>]+/.exec(raw);
  return m ? m[0] : undefined;
}

/**
 * Build a secret-scrubbed, idempotency-tagged `asana_create_task` payload
 * from a meeting action item. Pure.
 */
export function buildMeetingAsanaTaskPayload(input: {
  meetingId: string;
  meetingTitle: string;
  platform: MeetingPlatform;
  item: MeetingActionItemInput;
  target?: { workspace?: string; project?: string } | null;
}): { idempotencyKey: string; payload: MeetingAsanaTaskPayload } {
  const label = MEETING_PLATFORM_LABEL[input.platform] ?? 'meeting';
  const meetingName = cleanLine(input.meetingTitle, 140) || `${label} meeting`;
  const owner = input.item.owner ? cleanLine(input.item.owner, 80) || null : null;
  const rawName = cleanLine(input.item.text, PROACTIVE_LIMITS.titleMax);
  const idempotencyKey = meetingAsanaIdempotencyKey(input.meetingId, owner, rawName);

  const dueDate = parseMeetingDueDate(input.item.due);
  const dueOn = dueDate ? dueDate.toISOString().slice(0, 10) : undefined;

  const noteLines = [
    `Action item from "${meetingName}" (${label}).`,
    owner ? `Owner: ${owner}` : '',
    input.item.due ? `Due: ${cleanLine(input.item.due, 60)}` : '',
    '',
    `[digby-ref: ${idempotencyKey}]`,
  ].filter((l, idx, arr) => l !== '' || (idx > 0 && arr[idx - 1] !== ''));

  const name = redactOutboundSecrets(rawName).text.slice(0, PROACTIVE_LIMITS.titleMax);
  const notes = redactOutboundSecrets(noteLines.join('\n')).text.slice(0, 1200);

  const payload: MeetingAsanaTaskPayload = {
    name,
    notes,
    ...(input.target?.workspace ? { workspace: input.target.workspace } : {}),
    ...(input.target?.project ? { project: input.target.project } : {}),
    ...(dueOn ? { dueOn } : {}),
  };

  return { idempotencyKey, payload };
}

/**
 * Parse an ISO or explicit-year calendar date string safely (rejects bare
 * integers, relative prose like "Friday", and impossible dates like Feb 31).
 * Pure.
 */
export function parseMeetingDueDate(raw: unknown): Date | null {
  if (raw instanceof Date) {
    return Number.isFinite(raw.getTime()) ? new Date(raw.getTime()) : null;
  }
  if (typeof raw !== 'string') return null;
  const s = raw.trim();
  if (!s || s.length > 64) return null;

  // 1. Strict YYYY-MM-DD (17:00 UTC so it sits cleanly inside the calendar day across Americas/Europe).
  const ymd = /^(\d{4})-(\d{2})-(\d{2})$/.exec(s);
  if (ymd) {
    const year = Number(ymd[1]);
    const month = Number(ymd[2]);
    const day = Number(ymd[3]);
    if (year < 2000 || year > 2100 || month < 1 || month > 12 || day < 1 || day > 31) return null;
    const d = new Date(Date.UTC(year, month - 1, day, 17, 0, 0));
    if (d.getUTCFullYear() !== year || d.getUTCMonth() !== month - 1 || d.getUTCDate() !== day) return null;
    return d;
  }

  // 2. ISO 8601 date-time: YYYY-MM-DD[T ]HH:mm(:ss(.sss)?)?(Z|±HH:MM)?
  const isoDt = /^(\d{4})-(\d{2})-(\d{2})[T ]\d{2}:\d{2}(?::\d{2}(?:\.\d{1,3})?)?(?:Z|[+-]\d{2}:?\d{2})?$/i.exec(s);
  if (isoDt) {
    const year = Number(isoDt[1]);
    const month = Number(isoDt[2]);
    const day = Number(isoDt[3]);
    if (year < 2000 || year > 2100 || month < 1 || month > 12 || day < 1 || day > 31) return null;
    const cal = new Date(Date.UTC(year, month - 1, day));
    if (cal.getUTCFullYear() !== year || cal.getUTCMonth() !== month - 1 || cal.getUTCDate() !== day) return null;
    const normalized = /[zZ]|[+-]\d{2}:?\d{2}$/.test(s) ? s.replace(' ', 'T') : `${s.replace(' ', 'T')}Z`;
    const d = new Date(normalized);
    return Number.isNaN(d.getTime()) ? null : d;
  }

  // 3. Explicit MM/DD/YYYY
  const slash = /^(\d{1,2})\/(\d{1,2})\/(20\d{2})$/.exec(s);
  if (slash) {
    const month = Number(slash[1]);
    const day = Number(slash[2]);
    const year = Number(slash[3]);
    if (month < 1 || month > 12 || day < 1 || day > 31) return null;
    const d = new Date(Date.UTC(year, month - 1, day, 17, 0, 0));
    if (d.getUTCFullYear() !== year || d.getUTCMonth() !== month - 1 || d.getUTCDate() !== day) return null;
    return d;
  }

  // 4. Month-name date with an explicit 4-digit year (e.g. "Dec 5, 2026", "5 November 2026").
  if (/\b(jan|feb|mar|apr|may|jun|jul|aug|sep|sept|oct|nov|dec)[a-z]*\b/i.test(s) && /\b20\d{2}\b/.test(s)) {
    const ms = Date.parse(s);
    if (Number.isNaN(ms)) return null;
    const d = new Date(ms);
    const y = d.getUTCFullYear();
    if (y < 2000 || y > 2100) return null;
    return d;
  }

  return null;
}

/**
 * Extract real email addresses from `meeting.participants` (never hallucinating
 * addresses from display names). Falls back to `ownerEmail` when no external
 * participant emails are known. Pure.
 */
export function extractMeetingRecipients(
  participants: unknown,
  ownerEmail: string | null | undefined,
  knownOwnerAddresses: readonly string[] = [],
): MeetingRecipients {
  const owners = new Set<string>();
  for (const a of knownOwnerAddresses) {
    const norm = String(a ?? '').trim().toLowerCase();
    if (EMAIL_EXACT_RE.test(norm)) owners.add(norm);
  }
  const primaryOwner = String(ownerEmail ?? '').trim().toLowerCase();
  if (EMAIL_EXACT_RE.test(primaryOwner)) owners.add(primaryOwner);

  const found: string[] = [];
  const seen = new Set<string>();
  const list = Array.isArray(participants) ? participants : [];
  for (const entry of list) {
    const candidates: string[] = [];
    if (typeof entry === 'string') {
      candidates.push(...addressesIn(entry));
    } else if (entry && typeof entry === 'object') {
      const p = entry as Record<string, unknown>;
      if (typeof p.email === 'string') candidates.push(...addressesIn(p.email));
      if (typeof p.address === 'string') candidates.push(...addressesIn(p.address));
      if (typeof p.name === 'string') candidates.push(...addressesIn(p.name));
    }
    for (const addr of candidates) {
      const norm = addr.toLowerCase();
      if (!EMAIL_EXACT_RE.test(norm) || owners.has(norm) || seen.has(norm)) continue;
      seen.add(norm);
      found.push(norm);
      if (found.length >= MAX_MEETING_DRAFT_RECIPIENTS) break;
    }
    if (found.length >= MAX_MEETING_DRAFT_RECIPIENTS) break;
  }

  if (found.length > 0) {
    return { to: found, externalEmails: found, source: 'participants' };
  }
  if (EMAIL_EXACT_RE.test(primaryOwner)) {
    return { to: [primaryOwner], externalEmails: [], source: 'owner_fallback' };
  }
  return { to: [], externalEmails: [], source: 'none' };
}

/**
 * Build a concise, human-readable follow-up email draft from the meeting's
 * decisions, action items, and open questions. Outbound secrets are scrubbed.
 * Pure.
 */
export function buildMeetingFollowUpDraft(input: {
  title: string;
  platform: MeetingPlatform;
  summary: MeetingSummary;
  owner: { firstName?: string | null; name?: string | null };
  recipientSource: MeetingRecipients['source'];
}): { subject: string; body: string } {
  const label = MEETING_PLATFORM_LABEL[input.platform] ?? 'meeting';
  const cleanTitle = cleanLine(input.title, 160);
  const meetingRef = cleanTitle ? `"${cleanTitle}"` : `our ${label} meeting`;
  const rawSubject = `Follow-up: ${cleanTitle || `${label} meeting`}`.slice(0, PROACTIVE_LIMITS.draftSubjectMax);

  const greeting = input.recipientSource === 'owner_fallback' ? 'Hi team,' : 'Hi everyone,';
  const lines: string[] = [
    greeting,
    '',
    `Thanks for joining ${meetingRef}. Here is a quick recap of what we covered and next steps:`,
  ];

  if (input.summary.tldr) {
    lines.push('', cleanLine(input.summary.tldr, 400));
  }
  if (input.summary.decisions.length) {
    lines.push('', 'Decisions:');
    for (const d of input.summary.decisions.slice(0, 12)) {
      lines.push(`- ${cleanLine(d, 200)}`);
    }
  }
  if (input.summary.actionItems.length) {
    lines.push('', 'Action items:');
    for (const a of input.summary.actionItems.slice(0, 15)) {
      const meta = [a.owner ? `Owner: ${cleanLine(a.owner, 60)}` : '', a.due ? `due ${cleanLine(a.due, 40)}` : ''].filter(Boolean).join(', ');
      lines.push(`- ${cleanLine(a.text, 200)}${meta ? ` (${meta})` : ''}`);
    }
  }
  if (input.summary.openQuestions.length) {
    lines.push('', 'Open questions:');
    for (const q of input.summary.openQuestions.slice(0, 8)) {
      lines.push(`- ${cleanLine(q, 200)}`);
    }
  }
  const signOff = ownerFirstName(input.owner) || 'Best';
  lines.push('', signOff === 'Best' ? 'Best,' : `Best,\n${signOff}`);

  const rawBody = lines.join('\n').slice(0, PROACTIVE_LIMITS.draftBodyMax);
  return {
    subject: redactOutboundSecrets(rawSubject).text.slice(0, PROACTIVE_LIMITS.draftSubjectMax),
    body: redactOutboundSecrets(rawBody).text.slice(0, PROACTIVE_LIMITS.draftBodyMax),
  };
}

// ── Default runtime dependencies (lazy-loaded for keyless Jest isolation) ────

async function defaultOwnerAddresses(ownerId: string, accountEmail: string | null): Promise<string[]> {
  const out = new Set<string>();
  if (accountEmail) out.add(accountEmail.toLowerCase());
  try {
    const [g, m] = await Promise.all([
      (prisma as any).googleOAuthToken?.findMany?.({ where: { userId: ownerId }, select: { email: true }, take: 10 }) ?? [],
      (prisma as any).microsoftOAuthToken?.findUnique?.({ where: { userId: ownerId }, select: { email: true } }) ?? null,
    ]);
    for (const r of (g ?? []) as Array<{ email: string | null }>) if (r?.email) out.add(r.email.toLowerCase());
    if (m?.email) out.add(String(m.email).toLowerCase());
  } catch { /* account email alone */ }
  return [...out];
}

async function defaultIsAsanaConnected(ownerId: string, toolGroups: unknown): Promise<boolean> {
  const groups = normalizeAssistantToolGroups(toolGroups);
  if (groups !== null && !(groups as string[]).includes('connector_asana')) {
    return false;
  }
  if (!process.env.DATABASE_URL) return false;
  if (typeof (prisma as any).asanaOAuthToken?.findFirst !== 'function') return false;
  try {
    const { hasAsanaConnected } = await import('../asana/token-manager');
    return await hasAsanaConnected(ownerId);
  } catch {
    return false;
  }
}

async function defaultResolveAsanaTarget(ownerId: string): Promise<{ workspace?: string; project?: string } | null> {
  try {
    const asana = await import('../asana/asana-mcp');
    const [wsText, projText] = await Promise.all([
      asana.listWorkspaces(ownerId).catch(() => ''),
      asana.listProjects(ownerId).catch(() => ''),
    ]);
    const workspace = parseFirstAsanaGid(wsText);
    const project = parseFirstAsanaGid(projText);
    if (!workspace && !project) return null;
    return { ...(workspace ? { workspace } : {}), ...(project ? { project } : {}) };
  } catch {
    return null;
  }
}

async function defaultFindExistingAsanaTask(
  ownerId: string,
  idempotencyKey: string,
): Promise<{ taskId?: string; link?: string } | null> {
  try {
    const asana = await import('../asana/asana-mcp');
    const res = await asana.searchTasks(ownerId, idempotencyKey).catch(() => '');
    if (!res || ASANA_ERROR_TEXT_RE.test(res.trim())) return null;
    if (/(?:no tasks found|nothing matched|0 results)/i.test(res)) return null;
    const taskId = parseFirstAsanaGid(res);
    const link = parseFirstAsanaLink(res);
    if (res.includes(idempotencyKey) || taskId || link) {
      return { ...(taskId ? { taskId } : {}), ...(link ? { link } : {}) };
    }
    return null;
  } catch {
    return null;
  }
}

const defaultFollowThroughDeps: Required<MeetingFollowThroughDeps> = {
  async resolveMailProviders(ownerId, toolGroups) {
    try {
      const avail = await sourceAvailability(ownerId, toolGroups);
      return avail.mail;
    } catch {
      return [];
    }
  },
  async executeTool(userId, tool, args, ctx) {
    // Hard defense-in-depth: unattended meeting follow-through NEVER executes a send tool
    // and NEVER creates external Asana tasks unattended.
    if (tool === 'gmail_create_draft') {
      const { executeIntegrationTool } = await import('../../digby/coding/coding-integrations');
      return executeIntegrationTool(userId, tool, args, { sessionId: ctx.sessionId, machineTriggered: true });
    }
    if (tool === 'asana_create_task') {
      if (ctx.machineTriggered !== false || !ctx.userTurnAt) {
        return JSON.stringify({ ok: false, tool, reason: 'unattended_draft_only_guard' });
      }
      const { executeIntegrationTool } = await import('../../digby/coding/coding-integrations');
      return executeIntegrationTool(userId, tool, args, {
        sessionId: ctx.sessionId,
        userTurnAt: ctx.userTurnAt,
        machineTriggered: false,
      });
    }
    return JSON.stringify({ ok: false, tool, reason: 'draft_only_guard' });
  },
  ownerAddresses: defaultOwnerAddresses,
  isAsanaConnected: defaultIsAsanaConnected,
  resolveAsanaTarget: defaultResolveAsanaTarget,
  findExistingAsanaTask: defaultFindExistingAsanaTask,
};

function parseEnvelope(raw: string): any {
  try { return JSON.parse(raw); } catch { return null; }
}

function asanaForStorage(t: MeetingAsanaTaskOutcome): Record<string, unknown> {
  return {
    state: t.state,
    idempotencyKey: t.idempotencyKey,
    payload: t.payload,
    ...(t.confirmationId ? { confirmationId: t.confirmationId } : {}),
    ...(t.taskId ? { taskId: t.taskId } : {}),
    ...(t.link ? { link: t.link } : {}),
    ...(t.reason ? { reason: t.reason } : {}),
    ...(t.rule ? { rule: t.rule } : {}),
  };
}

function summarizeAsanaTask(payload: MeetingAsanaTaskPayload): string {
  const duePart = payload.dueOn ? ` (due ${payload.dueOn})` : '';
  return `Create Asana task "${cleanLine(payload.name, 120)}"${duePart}`;
}

function draftForStorage(d: MeetingFollowUpDraftOutcome): Record<string, unknown> {
  return {
    state: d.state,
    ...(d.provider ? { provider: d.provider } : {}),
    to: d.to,
    recipientSource: d.recipientSource,
    subject: d.subject,
    body: d.body,
    ...(d.confirmationId ? { confirmationId: d.confirmationId } : {}),
    ...(d.draftId ? { draftId: d.draftId } : {}),
    ...(d.link ? { link: d.link } : {}),
    ...(d.links ? { links: d.links } : {}),
    ...(d.reason ? { reason: d.reason } : {}),
    ...(d.rule ? { rule: d.rule } : {}),
  };
}

// ── Bounded draft-only email staging ─────────────────────────────────────────

/**
 * Stage at most ONE follow-up email draft through Digby's safe draft/handoff
 * rails (modeled directly on proactive-actions.ts). STRICTLY DRAFT-ONLY:
 * never calls gmail_send_email, outlook_send_mail, or send_email_as_digby.
 * Never throws.
 */
export async function stageMeetingFollowUpDraft(
  input: {
    ownerId: string;
    sessionId: string;
    meetingTitle: string;
    platform: MeetingPlatform;
    participants: unknown;
    owner: { email: string | null; firstName?: string | null; name?: string | null };
    agentToolGroups?: unknown;
    summary: MeetingSummary;
  },
  deps: MeetingFollowThroughDeps = {},
): Promise<MeetingFollowUpDraftOutcome> {
  const resolveProviders = deps.resolveMailProviders ?? defaultFollowThroughDeps.resolveMailProviders;
  const resolveAddresses = deps.ownerAddresses ?? defaultFollowThroughDeps.ownerAddresses;
  const executeTool = deps.executeTool ?? defaultFollowThroughDeps.executeTool;

  const knownOwners = await resolveAddresses(input.ownerId, input.owner.email).catch(() =>
    input.owner.email ? [input.owner.email.toLowerCase()] : [],
  );
  const recipients = extractMeetingRecipients(input.participants, input.owner.email, knownOwners);
  const { subject, body } = buildMeetingFollowUpDraft({
    title: input.meetingTitle,
    platform: input.platform,
    summary: input.summary,
    owner: input.owner,
    recipientSource: recipients.source,
  });

  const base: MeetingFollowUpDraftOutcome = {
    state: 'ready_to_paste',
    provider: null,
    to: recipients.to,
    recipientSource: recipients.source,
    subject,
    body,
  };

  if (!recipients.to.length) {
    return { ...base, reason: 'no_recipient' };
  }

  let providers: ProactiveProvider[] = [];
  try {
    providers = await resolveProviders(input.ownerId, input.agentToolGroups ?? null);
  } catch {
    providers = [];
  }
  const provider: ProactiveProvider | null = providers.includes('google')
    ? 'google'
    : providers.includes('microsoft')
      ? 'microsoft'
      : null;

  if (!provider) {
    return { ...base, reason: 'no_mail_connected' };
  }

  const withProvider: MeetingFollowUpDraftOutcome = { ...base, provider };
  const recordBaseline = (outcome: MeetingFollowUpDraftOutcome): MeetingFollowUpDraftOutcome => {
    if (outcome.state === 'saved' || outcome.state === 'approval' || outcome.state === 'handoff' || outcome.state === 'ready_to_paste') {
      void import('../memory/writing-style-calibration')
        .then((m) => m.recordStagedDraftBaseline({
          userId: input.ownerId,
          draftId: outcome.draftId ?? null,
          subject: outcome.subject,
          body: outcome.body,
          provider: outcome.provider ?? 'meeting',
        }))
        .catch(() => undefined);
    }
    return outcome;
  };
  const ctx: RuleGateContext = { userId: input.ownerId, sessionId: input.sessionId, machineTriggered: true };
  const sendTool = provider === 'google' ? 'gmail_send_email' : 'outlook_send_mail';
  const draftTool = provider === 'google' ? 'gmail_create_draft' : 'outlook_create_draft';
  const args: Record<string, unknown> = { to: recipients.to.join(', '), subject, body };

  try {
    // 1. Read the owner's email_send rule (evaluated only — NEVER executed).
    const sendEval = await evaluateActionRules(ctx, sendTool, args, 'allow');
    if (sendEval.decision === 'ask') {
      const staged = parseEnvelope(
        await stageRuleConfirmation(ctx, sendTool, args, summarizeRuleGovernedCall(sendTool, args), sendEval.triggeredBy),
      );
      return recordBaseline({
        ...withProvider,
        state: 'approval',
        ...(staged?.confirmationId ? { confirmationId: String(staged.confirmationId) } : {}),
        ...(sendEval.triggeredBy ? { rule: sendEval.triggeredBy.slice(0, 300) } : {}),
      });
    }
    if (sendEval.decision === 'handoff' || sendEval.decision === 'deny') {
      const env = parseEnvelope(buildHandoffEnvelope(sendTool, args, sendEval));
      return recordBaseline({
        ...withProvider,
        state: 'handoff',
        reason: sendEval.decision === 'deny' ? 'refused' : 'rule',
        ...(env?.links ? { links: env.links } : {}),
        ...(sendEval.triggeredBy ? { rule: sendEval.triggeredBy.slice(0, 300) } : {}),
      });
    }

    // 2a. Outlook: machine runs never write to Microsoft 365 (production rail) — hand over with compose link.
    if (provider === 'microsoft') {
      const env = parseEnvelope(buildHandoffEnvelope(draftTool, args, { category: 'documents', findings: [] }));
      return recordBaseline({
        ...withProvider,
        state: 'handoff',
        reason: 'machine_run',
        ...(env?.links ? { links: env.links } : {}),
      });
    }

    // 2b. Gmail: gate the draft write and create a single Gmail draft (never send).
    const gate = await gateIntegrationWrite(ctx, draftTool, args);
    if ('result' in gate) {
      const env = parseEnvelope(gate.result);
      if (env?.needsConfirmation) {
        return recordBaseline({
          ...withProvider,
          state: 'approval',
          confirmationId: String(env.confirmationId),
          ...(env.rule ? { rule: String(env.rule).slice(0, 300) } : {}),
        });
      }
      if (env?.handoff) {
        return recordBaseline({
          ...withProvider,
          state: 'handoff',
          reason: 'rule',
          ...(env.links ? { links: env.links } : {}),
          ...(env.rule ? { rule: String(env.rule).slice(0, 300) } : {}),
        });
      }
      return { ...withProvider, state: 'failed', reason: String(env?.reason ?? 'refused').slice(0, 60) };
    }

    const out = parseEnvelope(await executeTool(input.ownerId, draftTool, gate.args, { sessionId: ctx.sessionId }));
    if (out?.ok === true) {
      const draftId = typeof out.ids?.draftId === 'string' ? out.ids.draftId : undefined;
      const link = typeof out.ids?.link === 'string' && /^https:\/\//.test(out.ids.link) ? out.ids.link : DRAFTS_LINK[provider];
      return recordBaseline({ ...withProvider, state: 'saved', ...(draftId ? { draftId } : {}), link });
    }
    return { ...withProvider, state: 'failed', reason: String(out?.reason ?? 'draft_failed').slice(0, 60) };
  } catch (err: any) {
    logger.warn(`meetings: follow-up draft staging failed for ${input.ownerId.slice(0, 8)}: ${err?.name ?? 'error'}`);
    return { ...withProvider, state: 'failed', reason: 'error' };
  }
}

// ── Idempotent Asana task staging (respects unattended draft-only rule) ──────

/**
 * Stage (or, ONLY when human-attended AND permitted by action rules, create)
 * idempotent Asana tasks for extracted meeting action items.
 *
 * SAFETY INVARIANTS:
 *   1. Disconnected Asana (or agent toolGroups excluding `connector_asana`) is
 *      a clean zero-error no-op.
 *   2. Unattended runs (`attended !== true`) NEVER call `asana_create_task`;
 *      they evaluate action rules and stage a 1-tap approval card (or handoff
 *      payload when handoff/deny) carrying a deterministic idempotency key.
 *   3. Idempotent across repeated finalizations: existing `NamedAgentFinding`
 *      rows carrying the same `idempotencyKey` (or already closed as done/
 *      dismissed) are NEVER duplicated; attended runs also check remote Asana
 *      via `findExistingAsanaTask` before calling `asana_create_task`.
 * Never throws.
 */
export async function stageMeetingAsanaTasks(
  input: {
    meetingId: string;
    agentId: string;
    ownerId: string;
    sessionId: string;
    meetingTitle: string;
    platform: MeetingPlatform;
    agentToolGroups?: unknown;
    actionItems: readonly MeetingActionItemInput[];
    attended?: boolean;
    userTurnAt?: Date;
    now?: Date;
  },
  deps: MeetingFollowThroughDeps = {},
): Promise<MeetingAsanaFollowThroughOutcome> {
  const empty: MeetingAsanaFollowThroughOutcome = {
    connected: false,
    tasks: [],
    createdCount: 0,
    stagedCount: 0,
    handoffCount: 0,
    skippedCount: 0,
    dedupedCount: 0,
  };
  if (!input.actionItems.length) return empty;

  const isConnectedFn = deps.isAsanaConnected ?? defaultFollowThroughDeps.isAsanaConnected;
  const resolveTargetFn = deps.resolveAsanaTarget ?? defaultFollowThroughDeps.resolveAsanaTarget;
  const findExistingFn = deps.findExistingAsanaTask ?? defaultFollowThroughDeps.findExistingAsanaTask;
  const executeTool = deps.executeTool ?? defaultFollowThroughDeps.executeTool;

  const connected = await isConnectedFn(input.ownerId, input.agentToolGroups ?? null).catch(() => false);
  if (!connected) return empty;

  const now = input.now ?? new Date();
  const isAttended = input.attended === true || Boolean(input.userTurnAt);
  const ctx: RuleGateContext = isAttended
    ? { userId: input.ownerId, sessionId: input.sessionId, userTurnAt: input.userTurnAt ?? now, machineTriggered: false }
    : { userId: input.ownerId, sessionId: input.sessionId, machineTriggered: true };

  // Deduplicate action items within this batch up to MAX_MEETING_ASANA_TASKS.
  const candidates: Array<{ findingKey: string; item: MeetingActionItemInput }> = [];
  const seenKeys = new Set<string>();
  for (const raw of input.actionItems) {
    const text = cleanLine(raw.text, PROACTIVE_LIMITS.titleMax);
    if (!text) continue;
    const owner = raw.owner ? cleanLine(raw.owner, 80) || null : null;
    const findingKey = meetingActionFindingKey(input.meetingId, owner, text);
    if (seenKeys.has(findingKey)) continue;
    seenKeys.add(findingKey);
    candidates.push({ findingKey, item: { ...raw, text, owner } });
    if (candidates.length >= MAX_MEETING_ASANA_TASKS) break;
  }
  if (!candidates.length) return { ...empty, connected: true };

  // Load any previously persisted findings so re-finalizing NEVER duplicates cards or tasks.
  const existingByKey = new Map<string, { status: string; action: any }>();
  try {
    const rows = await prisma.namedAgentFinding.findMany({
      where: { agentId: input.agentId, key: { in: candidates.map((c) => c.findingKey) } },
      select: { key: true, status: true, action: true },
    });
    for (const r of rows as Array<{ key: string; status: string; action: any }>) {
      existingByKey.set(r.key, { status: r.status, action: r.action });
    }
  } catch { /* proceed with remote / rule guards */ }

  const target = await resolveTargetFn(input.ownerId).catch(() => null);
  const tasks: MeetingAsanaTaskOutcome[] = [];
  let createdCount = 0;
  let stagedCount = 0;
  let handoffCount = 0;
  let skippedCount = 0;
  let dedupedCount = 0;

  for (const { findingKey, item } of candidates) {
    const { idempotencyKey, payload } = buildMeetingAsanaTaskPayload({
      meetingId: input.meetingId,
      meetingTitle: input.meetingTitle,
      platform: input.platform,
      item,
      target,
    });

    const existing = existingByKey.get(findingKey);
    if (existing && (existing.status === 'done' || existing.status === 'dismissed')) {
      skippedCount += 1;
      tasks.push({
        itemKey: findingKey,
        idempotencyKey,
        state: 'skipped',
        deduped: true,
        reason: 'already_resolved',
        payload,
      });
      continue;
    }

    const prevAsana = existing?.action && typeof existing.action === 'object' ? (existing.action as any).asana : null;
    if (
      prevAsana
      && typeof prevAsana === 'object'
      && prevAsana.idempotencyKey === idempotencyKey
      && (prevAsana.state === 'created' || prevAsana.state === 'approval' || prevAsana.state === 'handoff')
    ) {
      dedupedCount += 1;
      tasks.push({
        itemKey: findingKey,
        idempotencyKey,
        state: prevAsana.state as MeetingAsanaTaskState,
        deduped: true,
        payload: prevAsana.payload ?? payload,
        ...(typeof prevAsana.confirmationId === 'string' ? { confirmationId: prevAsana.confirmationId } : {}),
        ...(typeof prevAsana.taskId === 'string' ? { taskId: prevAsana.taskId } : {}),
        ...(typeof prevAsana.link === 'string' ? { link: prevAsana.link } : {}),
        ...(typeof prevAsana.reason === 'string' ? { reason: prevAsana.reason } : {}),
        ...(typeof prevAsana.rule === 'string' ? { rule: prevAsana.rule } : {}),
      });
      continue;
    }

    try {
      const ruleEval = await evaluateActionRules(ctx, 'asana_create_task', payload, 'allow');

      if (ruleEval.decision === 'handoff' || ruleEval.decision === 'deny') {
        buildHandoffEnvelope('asana_create_task', payload, ruleEval);
        handoffCount += 1;
        tasks.push({
          itemKey: findingKey,
          idempotencyKey,
          state: 'handoff',
          reason: ruleEval.decision === 'deny' ? 'refused' : 'rule',
          ...(ruleEval.triggeredBy ? { rule: ruleEval.triggeredBy.slice(0, 300) } : {}),
          payload,
        });
        continue;
      }

      // Unattended runs NEVER execute asana_create_task — always stage a 1-tap approval card.
      if (!isAttended || ruleEval.decision === 'ask') {
        const triggeredBy =
          ruleEval.triggeredBy
          ?? (!isAttended ? 'Unattended meeting follow-through (1-tap Asana approval)' : undefined);
        const staged = parseEnvelope(
          await stageRuleConfirmation(
            ctx,
            'asana_create_task',
            payload,
            summarizeAsanaTask(payload),
            triggeredBy,
          ),
        );
        stagedCount += 1;
        tasks.push({
          itemKey: findingKey,
          idempotencyKey,
          state: 'approval',
          ...(staged?.confirmationId ? { confirmationId: String(staged.confirmationId) } : {}),
          ...(triggeredBy ? { rule: triggeredBy.slice(0, 300) } : {}),
          payload,
        });
        continue;
      }

      // Attended AND permitted by action rules: check remote Asana dedupe first so retries never duplicate.
      const existingRemote = await findExistingFn(input.ownerId, idempotencyKey).catch(() => null);
      if (existingRemote) {
        dedupedCount += 1;
        tasks.push({
          itemKey: findingKey,
          idempotencyKey,
          state: 'created',
          deduped: true,
          ...(existingRemote.taskId ? { taskId: existingRemote.taskId } : {}),
          ...(existingRemote.link ? { link: existingRemote.link } : {}),
          payload,
        });
        continue;
      }

      const gate = await gateIntegrationWrite(ctx, 'asana_create_task', payload);
      if ('result' in gate) {
        const env = parseEnvelope(gate.result);
        if (env?.needsConfirmation) {
          stagedCount += 1;
          tasks.push({
            itemKey: findingKey,
            idempotencyKey,
            state: 'approval',
            ...(env.confirmationId ? { confirmationId: String(env.confirmationId) } : {}),
            ...(env.rule ? { rule: String(env.rule).slice(0, 300) } : {}),
            payload,
          });
          continue;
        }
        if (env?.handoff) {
          handoffCount += 1;
          tasks.push({
            itemKey: findingKey,
            idempotencyKey,
            state: 'handoff',
            reason: 'rule',
            ...(env.rule ? { rule: String(env.rule).slice(0, 300) } : {}),
            payload,
          });
          continue;
        }
        tasks.push({
          itemKey: findingKey,
          idempotencyKey,
          state: 'failed',
          reason: String(env?.reason ?? 'refused').slice(0, 60),
          payload,
        });
        continue;
      }

      const out = parseEnvelope(
        await executeTool(input.ownerId, 'asana_create_task', gate.args, {
          sessionId: ctx.sessionId,
          userTurnAt: ctx.userTurnAt,
          machineTriggered: false,
        }),
      );
      if (out?.ok === true) {
        createdCount += 1;
        const taskId = typeof out.ids?.taskId === 'string'
          ? out.ids.taskId
          : parseFirstAsanaGid(typeof out.message === 'string' ? out.message : undefined);
        const link = typeof out.ids?.link === 'string' && /^https:\/\//.test(out.ids.link)
          ? out.ids.link
          : parseFirstAsanaLink(typeof out.message === 'string' ? out.message : undefined);
        tasks.push({
          itemKey: findingKey,
          idempotencyKey,
          state: 'created',
          ...(taskId ? { taskId } : {}),
          ...(link ? { link } : {}),
          payload,
        });
      } else {
        tasks.push({
          itemKey: findingKey,
          idempotencyKey,
          state: 'failed',
          reason: String(out?.reason ?? 'create_failed').slice(0, 60),
          payload,
        });
      }
    } catch (err: any) {
      logger.warn(`meetings: Asana task staging failed for ${input.ownerId.slice(0, 8)}: ${err?.name ?? 'error'}`);
      tasks.push({
        itemKey: findingKey,
        idempotencyKey,
        state: 'failed',
        reason: 'error',
        payload,
      });
    }
  }

  return {
    connected: true,
    ...(target?.workspace ? { workspace: target.workspace } : {}),
    ...(target?.project ? { project: target.project } : {}),
    tasks,
    createdCount,
    stagedCount,
    handoffCount,
    skippedCount,
    dedupedCount,
  };
}

// ── Idempotent commitment/finding upsert ─────────────────────────────────────

function resolveActionItemsWithDue(
  summaryItems: MeetingSummary['actionItems'],
  rawItems: readonly ActionItem[] | undefined,
): MeetingActionItemInput[] {
  const rawDueByKey = new Map<string, string>();
  for (const r of rawItems ?? []) {
    if (r?.due && typeof r.due === 'string' && r.due.trim()) {
      const k = itemKey(r.text);
      if (k && !rawDueByKey.has(k)) rawDueByKey.set(k, r.due.trim());
    }
  }
  return summaryItems
    .map((item) => {
      const text = cleanLine(item?.text, PROACTIVE_LIMITS.titleMax);
      const owner = item?.owner ? cleanLine(item.owner, 80) || null : null;
      const due = (typeof item?.due === 'string' && item.due.trim()) || rawDueByKey.get(itemKey(text)) || null;
      return { text, owner, ...(due ? { due } : {}) };
    })
    .filter((a) => !!a.text)
    .slice(0, MAX_MEETING_FOLLOWTHROUGH_ITEMS);
}

/**
 * Upsert one `NamedAgentFinding` row per extracted meeting action item, keyed
 * deterministically on `(agentId, meeting:<id>:action:<hash12>)`.
 * Preserves existing `status`, `resolvedAt`, and `action` closure metadata on
 * re-runs so repeated finalization never duplicates or reopens findings.
 */
export async function upsertMeetingActionFindings(input: {
  meetingId: string;
  agentId: string;
  ownerId: string;
  meetingTitle: string;
  platform: MeetingPlatform;
  actionItems: readonly MeetingActionItemInput[];
  participantEmails?: readonly string[];
  draft?: MeetingFollowUpDraftOutcome | null;
  asanaTasks?: readonly MeetingAsanaTaskOutcome[];
  now?: Date;
}): Promise<UpsertedMeetingFinding[]> {
  if (!input.actionItems.length) return [];
  const now = input.now ?? new Date();
  const label = MEETING_PLATFORM_LABEL[input.platform] ?? 'meeting';
  const meetingName = cleanLine(input.meetingTitle, 140) || `${label} meeting`;
  const storedDraft = input.draft ? draftForStorage(input.draft) : undefined;
  const participantEmails = (input.participantEmails ?? []).slice(0, MAX_MEETING_DRAFT_RECIPIENTS);
  const asanaByKey = new Map<string, MeetingAsanaTaskOutcome>();
  for (const t of input.asanaTasks ?? []) {
    if (t.state !== 'skipped') asanaByKey.set(t.itemKey, t);
  }

  const seenKeys = new Set<string>();
  const out: UpsertedMeetingFinding[] = [];

  for (const item of input.actionItems.slice(0, MAX_MEETING_FOLLOWTHROUGH_ITEMS)) {
    const text = cleanLine(item.text, PROACTIVE_LIMITS.titleMax);
    if (!text) continue;
    const owner = item.owner ? cleanLine(item.owner, 80) || null : null;
    const key = meetingActionFindingKey(input.meetingId, owner, text);
    if (seenKeys.has(key)) continue;
    seenKeys.add(key);

    const dueAt = parseMeetingDueDate(item.due);
    const summaryParts = [
      `Action item from "${meetingName}"`,
      owner ? `Owner: ${owner}` : '',
      item.due ? `Due: ${cleanLine(item.due, 40)}` : '',
    ].filter(Boolean);
    const summary = cleanLine(summaryParts.join(' · '), PROACTIVE_LIMITS.summaryMax);

    const checklist = [
      cleanLine(text, PROACTIVE_LIMITS.listItemMax),
      owner
        ? cleanLine(`Confirm completion with ${owner}`, PROACTIVE_LIMITS.listItemMax)
        : cleanLine('Confirm completion and close the loop', PROACTIVE_LIMITS.listItemMax),
    ].filter(Boolean);

    const asanaOutcome = asanaByKey.get(key);
    const storedAsana = asanaOutcome ? asanaForStorage(asanaOutcome) : undefined;

    const actionPayload: Record<string, unknown> = {
      checklist,
      meetingId: input.meetingId,
      meetingTitle: meetingName,
      owner,
      ...(item.due ? { due: cleanLine(item.due, 80) } : {}),
      ...(participantEmails.length ? { participantEmails } : {}),
      ...(storedDraft ? { draft: storedDraft } : {}),
      ...(storedAsana ? { asana: storedAsana } : {}),
    };

    // If an open finding already exists without Asana metadata (e.g. Asana was connected later),
    // attach `action.asana` on update without overwriting status, resolvedAt, or closure fields.
    let mergeAsanaAction: Record<string, unknown> | undefined;
    if (storedAsana && !asanaOutcome?.deduped) {
      const existing = await prisma.namedAgentFinding
        .findUnique({ where: { agentId_key: { agentId: input.agentId, key } }, select: { status: true, action: true } })
        .catch(() => null);
      if (existing && existing.status === 'open') {
        const curAction = existing.action && typeof existing.action === 'object' ? (existing.action as Record<string, unknown>) : {};
        if (!curAction.asana) {
          mergeAsanaAction = { ...curAction, asana: storedAsana };
        }
      }
    }

    const row = await prisma.namedAgentFinding.upsert({
      where: { agentId_key: { agentId: input.agentId, key } },
      create: {
        agentId: input.agentId,
        ownerId: input.ownerId,
        key,
        kind: 'open_loop',
        status: 'open',
        source: MEETING_FINDING_SOURCE,
        sourceId: input.meetingId.slice(0, 300),
        title: text,
        summary,
        dueAt,
        action: actionPayload as any,
        lastSeenAt: now,
      },
      update: {
        title: text,
        summary,
        ...(dueAt ? { dueAt } : {}),
        ...(mergeAsanaAction ? { action: mergeAsanaAction as any } : {}),
        lastSeenAt: now,
        seenCount: { increment: 1 },
      },
      select: { id: true, key: true, title: true, dueAt: true },
    });

    out.push({
      id: row.id,
      key: row.key,
      title: row.title,
      owner,
      dueAt: row.dueAt ?? dueAt,
    });
  }

  return out;
}

// ── End-to-end follow-through orchestrator ───────────────────────────────────

/**
 * Run the meeting follow-through pipeline after summary composition:
 *  1. Stage at most ONE bounded, draft-only follow-up email (failure-isolated).
 *  2. Stage idempotent Asana tasks when Asana is connected (unattended runs
 *     always stage 1-tap approval cards; never creates duplicates).
 *  3. Upsert idempotent `NamedAgentFinding` open loops for every action item
 *     (failure-isolated; 0 findings when there are no action items).
 * Never throws.
 */
export async function stageMeetingFollowThrough(
  input: MeetingFollowThroughInput,
  deps: MeetingFollowThroughDeps = {},
): Promise<MeetingFollowThroughResult> {
  const actionItems = resolveActionItemsWithDue(input.summary.actionItems, input.rawActionItems);
  const hasDecisions = input.summary.decisions.length > 0;
  if (!actionItems.length && !hasDecisions) {
    return { trackedCount: 0, findings: [], draft: null, asana: null, errors: [] };
  }

  const errors: string[] = [];
  const sessionId = input.agent.homeChatId ?? input.meeting.chatId ?? input.meeting.id;

  // 1. Stage a single bounded follow-up email draft (never sends; failures isolated).
  let draft: MeetingFollowUpDraftOutcome | null = null;
  try {
    draft = await stageMeetingFollowUpDraft(
      {
        ownerId: input.meeting.ownerId,
        sessionId,
        meetingTitle: input.meeting.title,
        platform: input.meeting.platform,
        participants: input.meeting.participants,
        owner: input.owner,
        agentToolGroups: input.agent.toolGroups,
        summary: { ...input.summary, actionItems },
      },
      deps,
    );
  } catch (err: any) {
    errors.push('draft_failed');
    logger.warn(`meetings: follow-up draft failed for meeting ${input.meeting.id.slice(0, 8)}: ${err?.name ?? 'error'}`);
  }

  // 2. Stage (or create when attended & permitted) idempotent Asana tasks when connected (failures isolated).
  let taskOutcome: MeetingAsanaFollowThroughOutcome | null = null;
  if (actionItems.length > 0) {
    try {
      taskOutcome = await stageMeetingAsanaTasks(
        {
          meetingId: input.meeting.id,
          agentId: input.meeting.agentId,
          ownerId: input.meeting.ownerId,
          sessionId,
          meetingTitle: input.meeting.title,
          platform: input.meeting.platform,
          agentToolGroups: input.agent.toolGroups,
          actionItems,
          attended: input.attended,
          userTurnAt: input.userTurnAt,
          now: input.now,
        },
        deps,
      );
    } catch (err: any) {
      errors.push('asana_failed');
      logger.warn(`meetings: Asana task staging failed for meeting ${input.meeting.id.slice(0, 8)}: ${err?.name ?? 'error'}`);
    }
  }

  // 3. Upsert idempotent open-loop commitments for extracted action items (0 rows when no action items).
  let findings: UpsertedMeetingFinding[] = [];
  if (actionItems.length > 0) {
    try {
      const externalEmails = draft?.recipientSource === 'participants' ? draft.to : [];
      findings = await upsertMeetingActionFindings({
        meetingId: input.meeting.id,
        agentId: input.meeting.agentId,
        ownerId: input.meeting.ownerId,
        meetingTitle: input.meeting.title,
        platform: input.meeting.platform,
        actionItems,
        participantEmails: externalEmails,
        draft,
        asanaTasks: taskOutcome?.connected ? taskOutcome.tasks : undefined,
        now: input.now,
      });
    } catch (err: any) {
      errors.push('findings_failed');
      logger.warn(`meetings: commitment finding upsert failed for meeting ${input.meeting.id.slice(0, 8)}: ${err?.name ?? 'error'}`);
    }
  }

  return { trackedCount: findings.length, findings, draft, asana: taskOutcome, errors };
}

// ── Home-chat markdown formatting ────────────────────────────────────────────

/**
 * Render the concise **Follow-through staged** section appended to the home-chat
 * meeting summary. Pure. Clean human-facing copy (no raw UUIDs or tool chrome).
 */
export function formatFollowThroughMarkdown(
  result: MeetingFollowThroughResult,
  opts: { agentName: string },
): string {
  if (!result.trackedCount && !result.draft) return '';

  const lines: string[] = ['**Follow-through staged**'];

  if (result.trackedCount > 0) {
    const noun = result.trackedCount === 1 ? 'open-loop commitment' : 'open-loop commitments';
    lines.push(
      `- **Commitments tracked:** ${result.trackedCount} ${noun} added to ${mdEscape(opts.agentName)}'s findings ledger (watched for follow-through and automatic closure).`,
    );
  } else {
    lines.push(`- **Commitments tracked:** No action items to track in ${mdEscape(opts.agentName)}'s findings ledger.`);
  }

  if (result.asana?.connected) {
    const a = result.asana;
    const parts: string[] = [];
    if (a.createdCount > 0) {
      parts.push(`created ${a.createdCount} Asana ${a.createdCount === 1 ? 'task' : 'tasks'}`);
    }
    if (a.stagedCount > 0) {
      parts.push(`staged ${a.stagedCount} Asana ${a.stagedCount === 1 ? 'task' : 'tasks'} in your approvals inbox for 1-tap review`);
    }
    if (a.handoffCount > 0) {
      parts.push(`prepared ${a.handoffCount} Asana ${a.handoffCount === 1 ? 'task' : 'tasks'} for manual creation`);
    }
    if (parts.length > 0) {
      const cap = parts[0].charAt(0).toUpperCase() + parts[0].slice(1);
      const rest = parts.slice(1).join('; ');
      const suffix = a.createdCount === 0 ? ' Nothing was created yet.' : '';
      lines.push(`- **Asana tasks:** ${cap}${rest ? `; ${rest}` : ''}.${suffix}`);
    }
  }

  if (result.draft) {
    const d = result.draft;
    const toList = d.to.slice(0, 5).join(', ') + (d.to.length > 5 ? `, +${d.to.length - 5} more` : '');
    const ownerNote = d.recipientSource === 'owner_fallback' ? ' (addressed to you so you can add attendees)' : '';

    if (d.state === 'saved') {
      const prov = d.provider ? PROVIDER_LABEL[d.provider] : 'email';
      const linkText = d.link ? ` ([Open Drafts](${d.link}))` : '';
      lines.push(`- **Follow-up email draft:** Saved in ${prov} drafts for ${mdEscape(toList)}${ownerNote}${linkText}. Nothing was sent.`);
    } else if (d.state === 'approval') {
      lines.push(`- **Follow-up email draft:** Held in your approvals inbox for review before sending to ${mdEscape(toList)}${ownerNote}. Nothing was sent.`);
    } else if (d.state === 'handoff') {
      const composeLink = d.links?.outlook ?? d.links?.mailto;
      const linkText = composeLink ? ` ([Open draft](${composeLink}))` : '';
      lines.push(`- **Follow-up email draft:** Ready to review and send to ${mdEscape(toList)}${ownerNote}${linkText}. Nothing was sent.`);
    } else {
      const toHint = toList ? ` (To: ${mdEscape(toList)}${ownerNote})` : '';
      lines.push(`- **Follow-up email draft:** Ready to paste${toHint}. Nothing was sent.`);
      const previewBody = d.body.length > 900 ? `${d.body.slice(0, 899).trimEnd()}…` : d.body;
      lines.push('', '```text', `Subject: ${d.subject}`, '', previewBody, '```');
    }
  }

  lines.push(
    '- **Next steps:** Reply here if you want to send the staged draft once approved, update recipients, or create tasks (for example in Asana) from any action item.',
  );

  return lines.join('\n');
}

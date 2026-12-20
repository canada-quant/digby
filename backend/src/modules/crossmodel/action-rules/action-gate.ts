/**
 * SUP-1 — the seam between the tool dispatchers and the user's approval rules.
 *
 * Callers (all at the point where a consequential call would otherwise run):
 *   - coding/agent.ts — integration writes (gmail_send_email, slack_post_message,
 *     x_post, calendar_create_event, docs_* …) via gateIntegrationWrite, and
 *     the user-MCP write branch (mcp_<server>_<tool>) via evaluateActionRules;
 *   - platform/platform-tools.ts — the consequential platform tools
 *     (send_chat_message, schedule_message, start_coding_session …) and
 *     send_email_as_digby, around the built-in confirmation gate;
 *   - coding/tools.ts — the ask-only destructive tools (a hand-off rule).
 *
 * Every caller passes TODAY's decision as `builtin`; evaluateActionRules
 * returns the resolver's answer (action-policy.ts). No rules → the built-in
 * decision, byte-identical behaviour (pinned by action-gate.test.ts).
 *
 * IMPORT DISCIPLINE: this module sits in the dispatch seams' static graphs, so
 * it imports only leaves (categories / policy / custom-rules / content-check)
 * and pending-confirmations (lazy prisma). The prisma-backed service is
 * dynamic-imported, and ONLY when the process has a database configured
 * (DATABASE_URL — always set in a real backend/worker; unset in jest suites
 * that never mocked prisma, which therefore see no rules = the built-in
 * decision). Tests inject their own loaders with __setActionGateDepsForTests.
 *
 * FAILURE POSTURE: a rule-store read failure falls back to the built-in
 * decision (today's protections) and logs nothing to the model — the rules
 * only ever ADD care, so losing them for one call degrades to the baseline,
 * never below it. An unavailable judge fails CLOSED for custom rules (the
 * rule applies) and OPEN for the content review (the deterministic scan
 * still stands).
 */

import { createHash } from 'crypto';
import { categorizeTool, categoryDef, type ActionCategory } from './action-categories';
import { resolveActionDecision, type BuiltinDecision, type CustomRuleHit, type InstancePolicy, type PolicyRule, type Resolution } from './action-policy';
import { describeAction, matchCustomRule, parseCustomRule, type ActionDescriptor } from './custom-rules';
import { checkPublicContent, judgeCustomRules, type UtilityChatFn } from './content-check';
// SUP-2: a named agent's tighten-only rules (pure leaf — no database chain).
import { namedAgentRuleHits, asPolicyRule, describeNamedAgentRule, type NamedAgentRule } from '../named-agents/named-agent-rules';
import { registerPendingConfirmation, consumePendingConfirmation, CONFIRMATION_TTL_MS } from '../../digby/platform/pending-confirmations';
import {
  GOOGLE_WRITE_TOOL_NAMES,
  googleWriteToolsDisabled,
  CONNECTOR_WRITE_TOOL_NAMES,
  connectorWriteToolsDisabled,
  HUMAN_TURN_CONNECTOR_WRITES,
  MICROSOFT_WRITE_TOOL_NAMES,
  HUMAN_TURN_MICROSOFT_WRITES,
  microsoftGraphToolsEnabled,
} from '../../digby/coding/integration-tool-schema';

/** The slice of ToolContext the rules read. */
export interface RuleGateContext {
  userId: string;
  sessionId: string;
  userTurnAt?: Date;
  machineTriggered?: boolean;
  permissionMode?: string;
}

export interface ActionGateDeps {
  loadRules?: (userId: string) => Promise<{ isChild: boolean; rules: PolicyRule[] }>;
  /**
   * SUP-2: the named agent whose chat this run is in, and its tighten-only
   * rules — null when the chat belongs to no (live) agent.
   */
  loadAgentRules?: (sessionId: string, userId: string) => Promise<{ name: string; rules: NamedAgentRule[] } | null>;
  loadPolicy?: () => Promise<InstancePolicy>;
  utilityChat?: UtilityChatFn;
  isGhost?: (sessionId: string) => Promise<boolean>;
}

let injected: ActionGateDeps | null = null;
/** Tests only: replace the store / judge seams (null restores the defaults). */
export function __setActionGateDepsForTests(deps: ActionGateDeps | null): void {
  injected = deps;
}

/** A real backend / worker always has a database; a bare jest graph does not. */
function storeConfigured(): boolean {
  return !!process.env.DATABASE_URL;
}

async function defaultLoadRules(userId: string) {
  const svc = await import('./action-rules.service');
  return svc.loadRulesForRun(userId);
}
async function defaultLoadAgentRules(sessionId: string, userId: string) {
  const runtime = await import('../named-agents/named-agent-runtime');
  return runtime.loadNamedAgentRulesForSession(sessionId, userId);
}
async function defaultLoadPolicy() {
  const svc = await import('./action-rules.service');
  return svc.loadInstancePolicy();
}
async function defaultIsGhost(sessionId: string): Promise<boolean> {
  try {
    const prisma = (await import('../../../config/database')).default as any;
    const row = await prisma.crossModelChat.findUnique({ where: { id: sessionId }, select: { ghostMode: true } });
    return row?.ghostMode === true;
  } catch {
    return true; // unknown → treat as ghost: never send content to a second model on a guess
  }
}

// The judge's verdicts for the SAME rules × the SAME action are reused for a
// few minutes, so a fleet lane repeating one send does not buy a judge call
// per repeat. Only real answers are cached (an outage is re-asked next time,
// and fails closed meanwhile); any rule edit changes the key.
const JUDGE_CACHE_TTL_MS = 10 * 60_000;
const JUDGE_CACHE_MAX = 500;
const judgeCache = new Map<string, { at: number; verdicts: Map<string, boolean> }>();
function judgeCacheKey(rules: ReadonlyArray<{ id: string; text: string }>, action: ActionDescriptor): string {
  return createHash('sha256')
    .update(JSON.stringify([rules.map((r) => [r.id, r.text]), action.tool, action.category, action.targets, action.subject ?? '', (action.text ?? '').slice(0, 400)]))
    .digest('hex');
}
function cachedVerdicts(key: string): Map<string, boolean> | null {
  const hit = judgeCache.get(key);
  if (!hit) return null;
  if (Date.now() - hit.at > JUDGE_CACHE_TTL_MS) { judgeCache.delete(key); return null; }
  return hit.verdicts;
}
function rememberVerdicts(key: string, verdicts: Map<string, boolean>): void {
  if (judgeCache.size >= JUDGE_CACHE_MAX) judgeCache.delete(judgeCache.keys().next().value as string);
  judgeCache.set(key, { at: Date.now(), verdicts });
}
/** Tests only. */
export function __clearActionJudgeCacheForTests(): void {
  judgeCache.clear();
}

/** No real person's turn behind this run (schedule / hook / agent wake / machine-classified). */
export function isMachineRun(ctx: Pick<RuleGateContext, 'userTurnAt' | 'machineTriggered'>): boolean {
  return !ctx.userTurnAt || ctx.machineTriggered === true;
}

export interface RuleEvaluation extends Resolution {
  category: ActionCategory | null;
  action: ActionDescriptor | null;
}

const builtinOnly = (builtin: BuiltinDecision, category: ActionCategory | null, action: ActionDescriptor | null, notes: string[] = []): RuleEvaluation =>
  ({ decision: builtin, source: 'builtin', notes, findings: [], category, action });

/**
 * Resolve one call against the user's rules. Never throws.
 */
export async function evaluateActionRules(ctx: RuleGateContext, tool: string, args: any, builtin: BuiltinDecision): Promise<RuleEvaluation> {
  const action = describeAction(tool, args);
  const category = action?.category ?? categorizeTool(tool, args);
  if (!action || !category) return builtinOnly(builtin, category, action);
  if (builtin === 'deny') return builtinOnly(builtin, category, action, ['built-in refusal']);
  const deps = injected ?? {};
  const live = !!injected || storeConfigured();
  if (!live) return builtinOnly(builtin, category, action);

  let rules: PolicyRule[] = [];
  let isChild = false;
  let instance: InstancePolicy = {};
  const notes: string[] = [];
  // SUP-2: the named agent's own rules load beside the user's. Same failure
  // posture as the user's rules (they only ever ADD care): an unreadable agent
  // row degrades to the owner's rules alone, never below them.
  // Injected test deps without a loader see no agent (the default would pull
  // the prisma chain this module keeps out of bare jest graphs).
  const loadAgent = deps.loadAgentRules ?? (injected ? null : defaultLoadAgentRules);
  const agentRead = loadAgent
    ? loadAgent(ctx.sessionId, ctx.userId).catch((err: any) => { notes.push(`agent rules unavailable (${String(err?.message ?? err).slice(0, 80)}) — your rules only`); return null; })
    : Promise.resolve(null);
  try {
    const [r, p] = await Promise.all([
      (deps.loadRules ?? defaultLoadRules)(ctx.userId),
      (deps.loadPolicy ?? defaultLoadPolicy)(),
    ]);
    rules = r.rules;
    isChild = r.isChild;
    instance = p;
  } catch (err: any) {
    notes.push(`rules unavailable (${String(err?.message ?? err).slice(0, 80)}) — built-in decision`);
    return builtinOnly(builtin, category, action, notes);
  }
  const agent = await agentRead;

  let ghostKnown: boolean | null = null;
  const ghost = async () => {
    if (ghostKnown === null) ghostKnown = await (deps.isGhost ?? defaultIsGhost)(ctx.sessionId).catch(() => true);
    return ghostKnown;
  };

  // Custom rules: deterministic first, the judge only for what it cannot read.
  const customHits: CustomRuleHit[] = [];
  const unparsed: PolicyRule[] = [];
  if (!isChild) {
    for (const rule of rules) {
      if (rule.scope !== 'custom') continue;
      const parsed = parseCustomRule(rule.match);
      if (parsed.loosening) continue;
      if (!parsed.understood) { unparsed.push(rule); continue; }
      const m = matchCustomRule(parsed, action);
      if (m === 'yes') customHits.push({ rule, why: 'matched' });
      else if (m === 'unknown') customHits.push({ rule, why: 'Digby could not confirm the channel, so it is asking to be safe' });
    }
    // SUP-2: the agent's rules enter as tightening hits (never as a per-action
    // rule, which is the only place an `allow` lowers a decision). Its custom
    // rules the parser cannot read join the SAME judge call as the user's.
    if (agent && agent.rules.length) {
      const agentHits = namedAgentRuleHits(agent.name, agent.rules, { tool, category, action });
      customHits.push(...agentHits.hits);
      for (const r of agentHits.unparsed) unparsed.push({ ...asPolicyRule(r), note: describeNamedAgentRule(agent.name, r) });
    }
    if (unparsed.length) {
      const judgeInput = unparsed.map((r) => ({ id: r.id, text: r.match }));
      const key = judgeCacheKey(judgeInput, action);
      let verdicts = cachedVerdicts(key);
      if (!verdicts) {
        verdicts = await judgeCustomRules(
          judgeInput,
          action,
          { ghost: await ghost(), ...(deps.utilityChat ? { utilityChat: deps.utilityChat } : {}) },
        ).catch(() => null);
        if (verdicts) rememberVerdicts(key, verdicts);
      }
      for (const rule of unparsed) {
        const v = verdicts?.get(rule.id);
        // An agent's rule carries its "why this asked" line (set above, in `note`).
        const label = rule.id.startsWith('agent:') && rule.note ? { label: rule.note } : {};
        if (v === true) customHits.push({ rule, why: 'checked by Digby’s judge model', ...label });
        else if (v === undefined) customHits.push({ rule, why: 'Digby could not check this rule, so it is asking to be safe', ...label });
      }
    }
  }

  // Content check before a public post.
  let findings: string[] = [];
  if (categoryDef(category).contentCheck && action.text) {
    const res = await checkPublicContent(action.text, { ghost: await ghost(), ...(deps.utilityChat ? { utilityChat: deps.utilityChat } : {}) }).catch(() => ({ findings: [], judged: false }));
    findings = res.findings;
    if (!res.judged) notes.push('content review model unavailable — deterministic scan only');
  }

  const resolution = resolveActionDecision({
    tool,
    category,
    builtin,
    rules,
    customHits,
    contentFindings: findings,
    instance,
    isChild,
    machineTriggered: isMachineRun(ctx),
    permissionMode: ctx.permissionMode,
  });
  return { ...resolution, notes: [...notes, ...resolution.notes], category, action };
}

// ── Staging a rule-triggered confirm card ───────────────────────────────────

const clip = (s: string, n: number): string => {
  const t = String(s ?? '');
  return t.length > n ? `${t.slice(0, n)}… (+${t.length - n} more characters)` : t;
};

/** The card summary for an integration / MCP write — what WILL execute on Confirm. Pure. */
export function summarizeRuleGovernedCall(tool: string, args: any): string {
  const a = args && typeof args === 'object' ? args : {};
  const S = (v: unknown) => (v == null ? '' : String(v));
  switch (tool) {
    case 'gmail_send_email':
    case 'send_email_as_digby': {
      const extra = [a.cc ? `cc ${S(a.cc)}` : '', a.bcc ? `bcc ${S(a.bcc)}` : ''].filter(Boolean).join(', ');
      return `Send email${tool === 'send_email_as_digby' ? ' as Digby' : ''} to ${S(a.to)}${extra ? ` (${extra})` : ''} — "${clip(S(a.subject), 160)}": ${clip(S(a.body ?? a.text), 600)}`;
    }
    case 'slack_post_message':
      return `Post to Slack ${S(a.channel)}${a.thread_ts ? ' (in a thread)' : ''}: ${clip(S(a.text), 600)}`;
    case 'discord_send_message':
      return `Send to Discord channel ${S(a.channelId)}: ${clip(S(a.text), 600)}`;
    case 'discord_send_dm':
      return `Send a Discord DM to ${S(a.userId)}: ${clip(S(a.text), 600)}`;
    case 'imessage_send':
      return `Send an iMessage to ${S(a.to)}: ${clip(S(a.text), 600)}`;
    case 'x_post':
      return `Post on X${a.replyToTweetId ? ` (reply to ${S(a.replyToTweetId)})` : a.quoteTweetId ? ` (quoting ${S(a.quoteTweetId)})` : ''}: ${clip(S(a.text), 600)}`;
    case 'calendar_create_event': {
      const who = Array.isArray(a.attendees) && a.attendees.length ? ` with ${a.attendees.map(S).join(', ')}` : '';
      return `Create calendar event "${clip(S(a.summary), 160)}" ${S(a.start)} → ${S(a.end)}${who}`;
    }
    // AGT-3 Microsoft 365 writes
    case 'outlook_send_mail':
    case 'outlook_create_draft': {
      const extra = [a.cc ? `cc ${S(a.cc)}` : '', a.bcc ? `bcc ${S(a.bcc)}` : ''].filter(Boolean).join(', ');
      return `${tool === 'outlook_create_draft' ? 'Save an Outlook draft' : 'Send email from Outlook'}${a.to ? ` to ${S(a.to)}` : ''}${extra ? ` (${extra})` : ''} — "${clip(S(a.subject), 160)}": ${clip(S(a.body), 600)}`;
    }
    case 'outlook_reply':
      return `Reply${a.replyAll === true ? ' to all' : ''} in Outlook to message ${S(a.messageId)}: ${clip(S(a.body), 600)}`;
    case 'outlook_create_event':
    case 'outlook_update_event': {
      const who = Array.isArray(a.attendees) && a.attendees.length ? ` with ${a.attendees.map(S).join(', ')}` : '';
      const time = a.start || a.end ? ` ${S(a.start)} → ${S(a.end)}` : '';
      return `${tool === 'outlook_update_event' ? `Change Outlook event ${S(a.eventId)}` : 'Create Outlook event'}${a.subject ? ` "${clip(S(a.subject), 160)}"` : ''}${time}${who}`;
    }
    case 'teams_post_channel_message':
      return `Post to Teams channel ${S(a.channelId)}${a.replyToMessageId ? ' (in a thread)' : ''}: ${clip(S(a.text), 600)}`;
    case 'teams_send_chat_message':
      return `Send in Teams chat ${S(a.chatId)}: ${clip(S(a.text), 600)}`;
    case 'onedrive_upload_file':
      return `Upload "${clip(S(a.name), 160)}" to OneDrive${a.folderPath ? ` /${S(a.folderPath)}` : ''} (${S(a.content).length} chars)`;
    default: {
      const { confirmationId: _c, ...rest } = a;
      return `Run ${tool}: ${clip(JSON.stringify(rest), 600)}`;
    }
  }
}

/** Stage a card for a call a RULE made ask. Returns the needsConfirmation envelope (string). */
export async function stageRuleConfirmation(
  ctx: RuleGateContext,
  tool: string,
  args: any,
  summary: string,
  triggeredBy: string | undefined,
): Promise<string> {
  const { confirmationId: _drop, ...staged } = args && typeof args === 'object' ? args : ({} as any);
  const reg = await registerPendingConfirmation({
    sessionId: ctx.sessionId,
    userId: ctx.userId,
    tool,
    args: staged,
    summary,
    origin: isMachineRun(ctx) ? 'machine' : 'user',
    ...(triggeredBy ? { triggeredBy } : {}),
  });
  return JSON.stringify({
    ok: false,
    needsConfirmation: true,
    confirmationId: reg.confirmationId,
    summary: reg.summary,
    ...(triggeredBy ? { rule: triggeredBy } : {}),
    expiresInMinutes: reg.expiresInMinutes,
    expiresAt: reg.expiresAt,
    instructions:
      'Nothing has happened yet. The user’s approval rules require THEIR confirmation for this action' + (triggeredBy ? ` (${triggeredBy})` : '') + '. ' +
      'Show the summary in your reply and ask them to confirm — they can also confirm or cancel it from the pending-action card in the app sidebar or on the Management page. ' +
      'The card stays pending until they answer. You CANNOT confirm it yourself in this turn — when the user confirms IN A NEW MESSAGE, re-call this tool with just the confirmationId (the staged arguments execute exactly as summarized). ' +
      'Do NOT call this tool again without confirmationId — that only stages a duplicate card.',
  }, null, 1);
}

/** The model re-called with a confirmationId: consume it (one-shot) or explain why not. */
export async function consumeRuleConfirmation(
  ctx: RuleGateContext,
  tool: string,
  confirmationId: string,
): Promise<{ ok: true; args: any } | { ok: false; message: string }> {
  const check = await consumePendingConfirmation({ confirmationId, sessionId: ctx.sessionId, tool, userTurnAt: ctx.userTurnAt });
  if (check.ok) return { ok: true, args: check.args };
  switch (check.reason) {
    case 'no_user_turn':
      return { ok: false, message: `This action needs the user's confirmation and this run was not started by a real user message, so it cannot confirm. Tell the user — they can confirm it from the pending-action card in the app sidebar.` };
    case 'same_turn':
      return { ok: false, message: `This confirmation was registered AFTER the user message that started this run — it only counts from a NEW user message. Ask the user to confirm in their next message, then re-call with confirmationId.` };
    case 'wrong_session':
      return { ok: false, message: `Confirmation "${confirmationId}" belongs to a different chat or tool call. Call ${tool} without confirmationId to stage a fresh card in THIS chat.` };
    case 'moot':
      return { ok: false, message: `Confirmation "${confirmationId}" auto-resolved as moot: ${check.detail}.` };
    default:
      return { ok: false, message: `Confirmation "${confirmationId}" is unknown, already resolved, or stale (a card can only execute within ${Math.round(CONFIRMATION_TTL_MS / 86_400_000)} days of staging). Call ${tool} without confirmationId to stage a fresh card.` };
  }
}

// ── Hand-off: Digby prepares it, the person does the final step ─────────────

const HANDOFF_WHERE: Partial<Record<ActionCategory, string>> = {
  agent_messages: 'Paste the message into that chat yourself.',
  schedules: 'Set up the schedule yourself from the chat’s schedules.',
  coding_work: 'Start the coding session yourself with this prompt.',
  public_share: 'Create the share link yourself from the Share menu.',
  account_security: 'Make this change yourself in the app.',
  delete: 'Delete it yourself if you still want it gone.',
  mcp_write: 'Run this yourself in that service.',
  plugin_tools: 'Run this yourself in that service.',
  payments: 'Make the payment yourself in that service.',
  documents: 'Create or edit the file yourself with this content.',
  tasks: 'Create or update the task yourself with these details.',
  calendar: 'Add the event yourself (the link opens a pre-filled Google Calendar event).',
};

/** Google Calendar template dates (`START/END`): all-day YYYYMMDD (end exclusive), else UTC basic format. Pure. */
export function gcalDates(startRaw: string, endRaw: string): string | null {
  const s = String(startRaw ?? '').trim();
  const e = String(endRaw ?? '').trim();
  const day = /^\d{4}-\d{2}-\d{2}$/;
  if (day.test(s) && day.test(e)) {
    const sd = new Date(`${s}T00:00:00Z`);
    let ed = new Date(`${e}T00:00:00Z`);
    if (Number.isNaN(sd.getTime()) || Number.isNaN(ed.getTime())) return null;
    if (ed.getTime() <= sd.getTime()) ed = new Date(sd.getTime() + 86_400_000);
    const f = (d: Date) => d.toISOString().slice(0, 10).replace(/-/g, '');
    return `${f(sd)}/${f(ed)}`;
  }
  const sd = new Date(s);
  const ed = new Date(e);
  if (Number.isNaN(sd.getTime()) || Number.isNaN(ed.getTime())) return null;
  const f = (d: Date) => d.toISOString().replace(/[-:]/g, '').replace(/\.\d{3}/, '');
  return `${f(sd)}/${f(ed)}`;
}

const MAILTO_BODY_MAX = 1500;

/** The hand-off envelope: the draft, a link that opens it where the person finishes it, and NO execution. Pure. */
export function buildHandoffEnvelope(tool: string, args: any, evaluation: Pick<Resolution, 'triggeredBy' | 'findings'> & { category?: ActionCategory | null }): string {
  const a = args && typeof args === 'object' ? { ...args } : ({} as any);
  delete a.confirmationId;
  const S = (v: unknown) => (v == null ? '' : String(v));
  const category = evaluation.category ?? categorizeTool(tool, a);
  let draft: Record<string, unknown> = a;
  const links: Record<string, string> = {};
  let where = (category && HANDOFF_WHERE[category]) || 'Do this yourself with the draft below.';
  if (tool === 'gmail_send_email' || tool === 'send_email_as_digby' || tool === 'gmail_create_draft') {
    const body = S(a.body ?? a.text);
    draft = { to: S(a.to), ...(a.cc ? { cc: S(a.cc) } : {}), ...(a.bcc ? { bcc: S(a.bcc) } : {}), subject: S(a.subject), body };
    const q = [
      a.cc ? `cc=${encodeURIComponent(S(a.cc))}` : '',
      a.bcc ? `bcc=${encodeURIComponent(S(a.bcc))}` : '',
      `subject=${encodeURIComponent(S(a.subject))}`,
      `body=${encodeURIComponent(body.slice(0, MAILTO_BODY_MAX))}`,
    ].filter(Boolean).join('&');
    links.mailto = `mailto:${S(a.to).split(/[,;\s]+/).filter(Boolean).map(encodeURIComponent).join(',')}?${q}`;
    where = body.length > MAILTO_BODY_MAX
      ? `Send it yourself: the mailto link opens it in the mail app with the first ${MAILTO_BODY_MAX} characters — paste the full body from the draft.`
      : 'Send it yourself: the mailto link opens it, ready to send, in the mail app.';
  } else if (tool === 'x_post') {
    draft = { text: S(a.text), ...(a.replyToTweetId ? { replyToTweetId: S(a.replyToTweetId) } : {}), ...(a.quoteTweetId ? { quoteTweetId: S(a.quoteTweetId) } : {}) };
    links.compose = `https://x.com/intent/post?text=${encodeURIComponent(S(a.text))}${a.replyToTweetId ? `&in_reply_to=${encodeURIComponent(S(a.replyToTweetId))}` : ''}`;
    where = 'Post it yourself: the link opens X with the text filled in.';
  } else if (tool === 'slack_post_message') {
    draft = { channel: S(a.channel), text: S(a.text), ...(a.thread_ts ? { thread_ts: S(a.thread_ts) } : {}) };
    where = `Post it yourself in Slack ${S(a.channel)} — copy the text below.`;
  } else if (tool === 'discord_send_message' || tool === 'discord_send_dm') {
    draft = { [tool === 'discord_send_dm' ? 'userId' : 'channelId']: S(tool === 'discord_send_dm' ? a.userId : a.channelId), text: S(a.text) };
    where = 'Send it yourself in Discord — copy the text below.';
  } else if (tool === 'imessage_send') {
    draft = { to: S(a.to), text: S(a.text) };
    links.sms = `sms:${encodeURIComponent(S(a.to))}?body=${encodeURIComponent(S(a.text))}`;
    where = 'Send it yourself: the link opens Messages with the text filled in.';
  } else if (tool === 'outlook_send_mail' || tool === 'outlook_create_draft') {
    // AGT-3: an Outlook compose deep link (Microsoft 365 web) plus the mailto fallback.
    const body = S(a.body);
    const short = body.slice(0, MAILTO_BODY_MAX);
    draft = { to: S(a.to), ...(a.cc ? { cc: S(a.cc) } : {}), ...(a.bcc ? { bcc: S(a.bcc) } : {}), subject: S(a.subject), body };
    const to = S(a.to).split(/[,;\s]+/).filter(Boolean);
    links.outlook = `https://outlook.office.com/mail/deeplink/compose?to=${encodeURIComponent(to.join(','))}`
      + (a.cc ? `&cc=${encodeURIComponent(S(a.cc))}` : '')
      + (a.bcc ? `&bcc=${encodeURIComponent(S(a.bcc))}` : '')
      + `&subject=${encodeURIComponent(S(a.subject))}&body=${encodeURIComponent(short)}`;
    links.mailto = `mailto:${to.map(encodeURIComponent).join(',')}?subject=${encodeURIComponent(S(a.subject))}&body=${encodeURIComponent(short)}`;
    where = body.length > MAILTO_BODY_MAX
      ? `Send it yourself: the Outlook link opens a pre-filled message (work or school account; the mailto link opens your mail app) with the first ${MAILTO_BODY_MAX} characters — paste the full body from the draft.`
      : 'Send it yourself: the Outlook link opens a pre-filled message in Outlook on the web (work or school account); the mailto link opens your mail app.';
  } else if (tool === 'outlook_reply') {
    draft = { messageId: S(a.messageId), ...(a.replyAll === true ? { replyAll: true } : {}), body: S(a.body) };
    where = 'Reply yourself: open the message in Outlook and paste the reply below.';
  } else if (tool === 'outlook_create_event' || tool === 'outlook_update_event') {
    const attendees = Array.isArray(a.attendees) ? a.attendees.map(S).filter(Boolean) : [];
    if (a.start && a.end && tool === 'outlook_create_event') {
      links.calendar = `https://outlook.office.com/calendar/0/deeplink/compose?subject=${encodeURIComponent(S(a.subject))}`
        + `&startdt=${encodeURIComponent(S(a.start))}&enddt=${encodeURIComponent(S(a.end))}`
        + (a.body ? `&body=${encodeURIComponent(S(a.body).slice(0, MAILTO_BODY_MAX))}` : '')
        + (a.location ? `&location=${encodeURIComponent(S(a.location))}` : '')
        + (attendees.length ? `&to=${encodeURIComponent(attendees.join(','))}` : '');
    }
    where = tool === 'outlook_create_event'
      ? 'Add the event yourself (the link opens a pre-filled Outlook calendar event, work or school account).'
      : 'Change the event yourself in Outlook with these details.';
  } else if (tool === 'teams_post_channel_message' || tool === 'teams_send_chat_message') {
    draft = { ...(tool === 'teams_post_channel_message' ? { teamId: S(a.teamId), channelId: S(a.channelId), ...(a.replyToMessageId ? { replyToMessageId: S(a.replyToMessageId) } : {}) } : { chatId: S(a.chatId) }), text: S(a.text) };
    where = `Send it yourself in Microsoft Teams${tool === 'teams_post_channel_message' ? ' (that channel)' : ' (that chat)'} — copy the text below.`;
  } else if (tool === 'calendar_create_event') {
    const dates = gcalDates(S(a.start), S(a.end));
    if (dates) {
      const attendees = Array.isArray(a.attendees) ? a.attendees.map(S).filter(Boolean) : [];
      links.calendar = `https://calendar.google.com/calendar/render?action=TEMPLATE&text=${encodeURIComponent(S(a.summary))}&dates=${dates}`
        + (a.description ? `&details=${encodeURIComponent(S(a.description))}` : '')
        + (a.location ? `&location=${encodeURIComponent(S(a.location))}` : '')
        + (attendees.length ? `&add=${encodeURIComponent(attendees.join(','))}` : '');
    }
  }
  return JSON.stringify({
    ok: false,
    tool,
    handoff: true,
    executed: false,
    ...(evaluation.triggeredBy ? { rule: evaluation.triggeredBy } : {}),
    ...(evaluation.findings?.length ? { findings: evaluation.findings } : {}),
    draft,
    ...(Object.keys(links).length ? { links } : {}),
    message:
      `NOT DONE — the user's approval rules hand this action to them${evaluation.triggeredBy ? ` (${evaluation.triggeredBy})` : ''}. ${where} ` +
      'Show the draft in your reply (in a code block so it can be copied) with the link as a markdown link, and say they finish it themselves. ' +
      'Do not call this tool again for this action and never say it was done.',
  }, null, 1);
}

// ── Integration writes (agent.ts) ───────────────────────────────────────────

const GOOGLE_WRITES = new Set(GOOGLE_WRITE_TOOL_NAMES);
const CONNECTOR_WRITES = new Set(CONNECTOR_WRITE_TOOL_NAMES);
const MICROSOFT_WRITES = new Set(MICROSOFT_WRITE_TOOL_NAMES);

/**
 * TODAY's decision for an integration write in this run: 'deny' when the
 * executor itself will refuse (the instance switched the tool family off, or a
 * scheduled run tries to send from the person's accounts), else 'allow' (a
 * write executes directly). Pure apart from the kill-switch env reads.
 */
export function integrationBuiltin(ctx: Pick<RuleGateContext, 'userTurnAt'>, tool: string): BuiltinDecision {
  if (GOOGLE_WRITES.has(tool) && googleWriteToolsDisabled()) return 'deny';
  if (CONNECTOR_WRITES.has(tool) && connectorWriteToolsDisabled()) return 'deny';
  if ((tool === 'gmail_send_email' || HUMAN_TURN_CONNECTOR_WRITES.has(tool)) && !ctx.userTurnAt) return 'deny';
  // AGT-3: Microsoft 365 — off unless configured; sends/posts need a human turn (the executor refuses both).
  if (MICROSOFT_WRITES.has(tool) && !microsoftGraphToolsEnabled()) return 'deny';
  if (HUMAN_TURN_MICROSOFT_WRITES.has(tool) && !ctx.userTurnAt) return 'deny';
  return 'allow';
}

/**
 * Gate one integration write. `{ result }` = answer the model with this and do
 * NOT execute; `{ args }` = execute with these args (the STAGED args on a
 * confirmed re-call — WYSIWYG, never the re-call's own).
 */
export async function gateIntegrationWrite(
  ctx: RuleGateContext,
  tool: string,
  args: any,
): Promise<{ result: string } | { args: any }> {
  const confirmationId = typeof args?.confirmationId === 'string' ? args.confirmationId.trim() : '';
  if (confirmationId) {
    const c = await consumeRuleConfirmation(ctx, tool, confirmationId);
    if (c.ok) return { args: c.args };
    return { result: JSON.stringify({ ok: false, tool, reason: 'confirmation_refused', message: c.message }) };
  }
  const builtin = integrationBuiltin(ctx, tool);
  if (builtin === 'deny') return { args }; // the executor answers with its own refusal
  const ev = await evaluateActionRules(ctx, tool, args, builtin);
  if (ev.decision === 'handoff') return { result: buildHandoffEnvelope(tool, args, ev) };
  if (ev.decision === 'ask') return { result: await stageRuleConfirmation(ctx, tool, args, summarizeRuleGovernedCall(tool, args), ev.triggeredBy) };
  return { args };
}

// ── Platform tools (platform-tools.ts) ──────────────────────────────────────

/** Non-consequential platform tools the rules also govern (built-in: execute directly). */
export const RULE_GOVERNED_DIRECT_PLATFORM_TOOLS: ReadonlySet<string> = new Set(['send_email_as_digby']);

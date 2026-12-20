/**
 * SUP-5 proactive agents (ported from public 1af965b / PR #127) — what the
 * agent DOES with a finding.
 *
 *   deadline / meeting   PREPARES: the checklist or the prep brief (attendees,
 *                        the related recent threads and documents, open
 *                        questions) is stored on the finding. Nothing leaves.
 *   open_loop            FOLLOWS UP: a reply or nudge, DRAFT ONLY, routed by
 *                        the owner's approval rules (draftFollowUp).
 *   decision             ESCALATES: an owner-inbox card with the options and
 *                        a recommendation (escalateDecision).
 *
 * DRAFT ONLY — NEVER A SEND. A pass is a machine run (no person's turn), so:
 *   1. The would-be send (gmail_send_email / outlook_send_mail) is evaluated
 *      against the owner's and the agent's rules (email_send, tighten-only) to
 *      read what the owner wants for an email like this — it is NEVER
 *      executed here:
 *        ask      → it is STAGED as an approval card (pending confirmation,
 *                   origin 'machine'): HELD in the owner's inbox, sent only if
 *                   the owner clicks Confirm there — their own action;
 *        handoff  → nothing is written; the draft stays on the finding with
 *                   the mail-app links, for the owner to send themselves;
 *        allow    → the built-in for a machine run: draft instead.
 *   2. Gmail: the draft goes through the SAME gate an agent's draft tool call
 *      takes (gateIntegrationWrite: gmail_create_draft, the 'documents'
 *      category), then the SAME executor (executeIntegrationTool, with no
 *      user turn), so it lands where the draft tool saves it.
 *      Outlook (production rail, AGT-3 port wave B): EVERY Microsoft write
 *      needs a human-attended turn — machine runs get the read-only Microsoft
 *      tools and the executor refuses `machine_run`. So a pass never calls
 *      outlook_create_draft: the draft is HANDED to the owner (state
 *      'handoff', reason 'machine_run') with the Outlook compose deep link —
 *      production's own hand-off envelope, nothing written to their mailbox.
 * Recipients are never the model's: a draft goes to the thread's own other
 * participants (proactiveRecipients), never to an address an email asked for.
 *
 * ESCALATION DELIVERY (production reconcile). The card is the harness's own
 * filing, addressed to the OWNER by construction, so it is filed with
 * machineTriggered:false — a supervisor first-responder (the Fleet / project
 * supervisor triage of machine-filed cards) must never see an owner's
 * personal mail decision. HOW the owner hears of it is production's
 * owner-interrupt economy: only a decision due within
 * PROACTIVE_LIMITS.urgentWithinHours is marked urgent (an immediate DM and
 * browser notification); every other card joins the owner's 12 h digest.
 * Noise is bounded upstream: the stable finding key, the per-pass cap, the
 * per-agent and per-owner daily caps and quiet hours (proactive-pass.ts).
 */

import logger from '../../../../utils/logger';
import {
  buildHandoffEnvelope,
  evaluateActionRules,
  gateIntegrationWrite,
  stageRuleConfirmation,
  summarizeRuleGovernedCall,
  type RuleGateContext,
} from '../../action-rules/action-gate';
import { PROACTIVE_LIMITS } from './proactive-limits';
import { replySubject } from './proactive-prompt';
import type { MailItem } from './proactive-sources';

export type DraftState = 'saved' | 'approval' | 'handoff' | 'failed' | 'skipped';

export interface DraftOutcome {
  state: DraftState;
  provider: 'google' | 'microsoft';
  to: string[];
  subject: string;
  body: string;
  /** The pending confirmation (an approval card in the owner's inbox). */
  confirmationId?: string;
  draftId?: string;
  /** Where the owner opens the saved draft (or finishes a hand-off). */
  link?: string;
  links?: Record<string, string>;
  /** Why a draft was not saved (rule, refusal, cap, machine run) — a short phrase, never content. */
  reason?: string;
  /** The rule that asked, as the approval rules phrase it. */
  rule?: string;
}

export interface EscalationOutcome {
  state: 'filed' | 'pending' | 'refused';
  questionId?: string;
  reason?: string;
}

export interface ProactiveActionDeps {
  /** The integration executor (the draft tools). */
  executeTool: (userId: string, tool: string, args: any, ctx: { sessionId: string }) => Promise<string>;
  /** The owner inbox (platform/owner-questions flagOwnerQuestion). */
  flagQuestion: (input: Record<string, unknown>) => Promise<{ kind: string; question?: { id: string }; refused?: string }>;
}

export const defaultActionDeps: ProactiveActionDeps = {
  async executeTool(userId, tool, args, ctx) {
    const { executeIntegrationTool } = await import('../../../digby/coding/coding-integrations');
    // No userTurnAt + machineTriggered: a machine run. The executor refuses every send (and every Microsoft write) on such a run anyway.
    return executeIntegrationTool(userId, tool, args, { sessionId: ctx.sessionId, machineTriggered: true });
  },
  async flagQuestion(input) {
    const { flagOwnerQuestion } = await import('../../../digby/platform/owner-questions');
    return flagOwnerQuestion(input as any) as any;
  },
};

const DRAFTS_LINK: Record<'google' | 'microsoft', string> = {
  google: 'https://mail.google.com/mail/u/0/#drafts',
  microsoft: 'https://outlook.office.com/mail/drafts',
};

/**
 * Who a follow-up goes to — from the source message's own headers, never from
 * the model: a "waiting" nudge to the people the owner wrote to; a "promised"
 * reply to the sender (or, on the owner's own sent message, its recipients).
 * The owner's own addresses are removed; at most 5. Pure.
 */
export function proactiveRecipients(item: MailItem, loop: 'promised' | 'waiting', ownerAddresses: string[]): string[] {
  const owners = new Set(ownerAddresses.map((a) => a.toLowerCase()));
  const pick = item.folder === 'sent' || loop === 'waiting' ? item.toAddresses : item.fromAddress ? [item.fromAddress] : [];
  return [...new Set(pick.map((a) => a.toLowerCase()))].filter((a) => /^[^\s@<>(),;:"]+@[^\s@<>(),;:"]+\.[^\s@<>(),;:"]+$/.test(a) && !owners.has(a)).slice(0, 5);
}

function parseEnvelope(raw: string): any {
  try { return JSON.parse(raw); } catch { return null; }
}

/** Draft a follow-up through the owner's approval rules (see the header). Never sends. Never throws. */
export async function draftFollowUp(
  input: { ownerId: string; chatId: string; item: MailItem; loop: 'promised' | 'waiting'; draft: { subject: string; body: string }; ownerAddresses: string[] },
  deps: ProactiveActionDeps = defaultActionDeps,
): Promise<DraftOutcome> {
  const provider = input.item.provider;
  const to = proactiveRecipients(input.item, input.loop, input.ownerAddresses);
  const subject = (input.draft.subject || replySubject(input.item.subject)).slice(0, PROACTIVE_LIMITS.draftSubjectMax);
  const body = input.draft.body.slice(0, PROACTIVE_LIMITS.draftBodyMax);
  const base: DraftOutcome = { state: 'skipped', provider, to, subject, body };
  const recordBaseline = (outcome: DraftOutcome): DraftOutcome => {
    if (outcome.state === 'saved' || outcome.state === 'approval' || outcome.state === 'handoff') {
      void import('../../memory/writing-style-calibration')
        .then((m) => m.recordStagedDraftBaseline({
          userId: input.ownerId,
          draftId: outcome.draftId ?? null,
          subject: outcome.subject,
          body: outcome.body,
          provider: outcome.provider,
        }))
        .catch(() => undefined);
    }
    return outcome;
  };
  if (!to.length) return { ...base, reason: 'no_recipient' };
  // A machine run: no userTurnAt, machineTriggered — the posture of a scheduled run.
  const ctx: RuleGateContext = { userId: input.ownerId, sessionId: input.chatId, machineTriggered: true };
  const sendTool = provider === 'google' ? 'gmail_send_email' : 'outlook_send_mail';
  const draftTool = provider === 'google' ? 'gmail_create_draft' : 'outlook_create_draft';
  const args: Record<string, unknown> = { to: to.join(', '), subject, body, ...(provider === 'google' && input.item.account ? { label: input.item.account } : {}) };
  try {
    // 1. What the owner wants for an email like this (email_send). Evaluated, never executed.
    const send = await evaluateActionRules(ctx, sendTool, args, 'allow');
    if (send.decision === 'ask') {
      const staged = parseEnvelope(await stageRuleConfirmation(ctx, sendTool, args, summarizeRuleGovernedCall(sendTool, args), send.triggeredBy));
      return recordBaseline({ ...base, state: 'approval', ...(staged?.confirmationId ? { confirmationId: String(staged.confirmationId) } : {}), ...(send.triggeredBy ? { rule: send.triggeredBy.slice(0, 300) } : {}) });
    }
    if (send.decision === 'handoff' || send.decision === 'deny') {
      const env = parseEnvelope(buildHandoffEnvelope(sendTool, args, send));
      return recordBaseline({ ...base, state: 'handoff', reason: send.decision === 'deny' ? 'refused' : 'rule', ...(env?.links ? { links: env.links } : {}), ...(send.triggeredBy ? { rule: send.triggeredBy.slice(0, 300) } : {}) });
    }
    // 2a. Outlook: a machine run never writes to the owner's Microsoft mailbox (production rail) — hand the draft over.
    if (provider === 'microsoft') {
      const env = parseEnvelope(buildHandoffEnvelope(draftTool, args, { category: 'documents', findings: [] }));
      return recordBaseline({ ...base, state: 'handoff', reason: 'machine_run', ...(env?.links ? { links: env.links } : {}) });
    }
    // 2b. Gmail: allowed to send ⇒ a machine run drafts instead, through the draft tool's own gate.
    const gate = await gateIntegrationWrite(ctx, draftTool, args);
    if ('result' in gate) {
      const env = parseEnvelope(gate.result);
      if (env?.needsConfirmation) return recordBaseline({ ...base, state: 'approval', confirmationId: String(env.confirmationId), ...(env.rule ? { rule: String(env.rule).slice(0, 300) } : {}) });
      if (env?.handoff) return recordBaseline({ ...base, state: 'handoff', reason: 'rule', ...(env.links ? { links: env.links } : {}), ...(env.rule ? { rule: String(env.rule).slice(0, 300) } : {}) });
      return { ...base, state: 'failed', reason: String(env?.reason ?? 'refused').slice(0, 60) };
    }
    const out = parseEnvelope(await deps.executeTool(input.ownerId, draftTool, gate.args, { sessionId: input.chatId }));
    if (out?.ok === true) {
      const draftId = typeof out.ids?.draftId === 'string' ? out.ids.draftId : undefined;
      const link = typeof out.ids?.link === 'string' && /^https:\/\//.test(out.ids.link) ? out.ids.link : DRAFTS_LINK[provider];
      return recordBaseline({ ...base, state: 'saved', ...(draftId ? { draftId } : {}), link });
    }
    return { ...base, state: 'failed', reason: String(out?.reason ?? 'draft_failed').slice(0, 60) };
  } catch (err: any) {
    logger.warn(`proactive: follow-up draft failed for ${input.ownerId}: ${err?.name ?? 'error'}`);
    return { ...base, state: 'failed', reason: 'error' };
  }
}

const SOURCE_LABEL: Record<string, string> = {
  gmail: 'Gmail', outlook: 'Outlook', google_calendar: 'Google Calendar', outlook_calendar: 'Outlook calendar', google_drive: 'Google Drive', onedrive: 'OneDrive', meeting: 'Meeting notes',
};

/** Is a decision due soon enough that the owner should hear now (not in the digest)? Pure. */
export function decisionIsUrgent(dueAt: Date | null | undefined, now: Date): boolean {
  if (!dueAt) return false;
  const t = new Date(dueAt).getTime();
  return Number.isFinite(t) && t - now.getTime() <= PROACTIVE_LIMITS.urgentWithinHours * 3_600_000;
}

/** Put a decision in the owner's inbox: a concise card with the options and a recommendation. Never throws. */
export async function escalateDecision(
  input: {
    ownerId: string; chatId: string; agentName: string; source: string; title: string; summary: string;
    decision: { question: string; options: string[]; recommendation: string };
    /** Due soon (decisionIsUrgent) — the owner is told now instead of in the 12 h digest. */
    urgent?: boolean;
  },
  deps: ProactiveActionDeps = defaultActionDeps,
): Promise<EscalationOutcome> {
  const options = input.decision.options.slice(0, PROACTIVE_LIMITS.optionsMax).map((label, i) => ({ id: `o${i + 1}`, label }));
  const context = [
    input.summary,
    input.decision.recommendation ? `Recommendation: ${input.decision.recommendation}` : '',
    `Found in ${SOURCE_LABEL[input.source] ?? 'your accounts'} by ${input.agentName} (proactive pass). Nothing was sent.`,
  ].filter(Boolean).join('\n');
  try {
    const r = await deps.flagQuestion({
      chatId: input.chatId,
      userId: input.ownerId,
      question: (input.decision.question || input.title).slice(0, 300),
      context,
      ...(options.length >= 2 ? { options } : {}),
      // Addressed to the OWNER by construction (an email asked them) — never a
      // supervisor's first-responder triage (see the header).
      machineTriggered: false,
      ...(input.urgent === true ? { urgent: true } : {}),
    });
    if ((r.kind === 'created' || r.kind === 'deduped') && r.question?.id) return { state: 'filed', questionId: r.question.id };
    // The inbox's own caps (open cards per chat, cards per hour) are temporary: try again on a later pass.
    if (r.refused === 'cap') return { state: 'pending', reason: 'inbox_full' };
    return { state: 'refused', reason: String(r.refused ?? r.kind ?? 'refused').slice(0, 60) };
  } catch (err: any) {
    logger.warn(`proactive: escalation failed for ${input.ownerId}: ${err?.name ?? 'error'}`);
    return { state: 'pending', reason: 'error' };
  }
}

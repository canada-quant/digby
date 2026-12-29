/**
 * First-class confirmation UX — HTTP surface (backend half).
 *
 *  - POST /chats/:chatId/questions/:questionId { answer } — resolves an
 *    ask_user question a CHAT run is blocked on. Chat runs execute IN THIS
 *    PROCESS (unlike coding runs, which live on the worker tier), so the
 *    pending question sits in this process's question-registry and resolves
 *    directly — no Redis mailbox hop (that transport is the coding endpoint's:
 *    POST /coding/questions/:questionId, unchanged for coding sessions).
 *  - GET  /confirmations/pending — the sidebar indicator poll: one Prisma read
 *    for the user's (non-archived) chats, one MGET over their
 *    `confirm:pending:{chatId}` presence keys (confirm-pending.ts), PLUS the
 *    DB-persisted consequential-tool confirmations (platform/pending-confirmations)
 *    merged in as kind:'confirmation' entries — including recently-expired
 *    unresolved ones, marked expired:true (non-actionable trace, f789d84e).
 *  - POST /confirmations/:confirmationId/confirm — the owner clicked Confirm on
 *    the sidebar card: consumes the staged row (one-shot) and executes the
 *    STORED args server-side (never client-supplied ones).
 *  - POST /confirmations/:confirmationId/cancel — discards a staged action.
 *
 * Auth is app-level (digby.routes.ts mounts behind the single
 * /api/digby `authenticate` guard); ownership is re-checked per request.
 */

import { Request, Response } from 'express';
import { randomUUID } from 'crypto';
import prisma from '../../config/database';
import logger from '../../utils/logger';
import { readConfirmPendingForChats, claimQuestionResolution, releaseQuestionResolutionClaim, clearConfirmPending } from './confirm-pending';
import { extractReceipt, ToolReceipt, WEB_PROBE_RECEIPT_TOOLS_SET } from './coding/run-receipts';
import { recordRunReceiptAsync } from './coding/run-receipts.service';
import { buildApprovalPreview, extractExternalReceipt, type ApprovalPreview, type ExternalReceipt } from './action-rules/approval-preview';
import {
  getPendingConfirmation,
  listPendingConfirmationsForUser,
  listRecentlyExpiredConfirmationsForUser,
  recordConfirmationResult,
  resolveConfirmationIfMoot,
  resolvePendingConfirmation,
} from './platform/pending-confirmations';
import {
  answerOwnerQuestion,
  dismissOwnerQuestion,
  listOpenOwnerQuestionsForUser,
  resolveOwnerQuestionsForChatAnswer,
} from './platform/owner-questions';
import { persistQuestionAnswerRow } from './question-answer-transcript';
import {
  formatAskUserBatchAnswers,
  type AskUserOptionDetail,
  type AskUserQuestionItem,
} from './coding/ask-user-options';

function parseStructuredAnswers(raw: unknown): Record<string, string | string[]> | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const out: Record<string, string | string[]> = {};
  for (const [k, v] of Object.entries(raw as Record<string, unknown>)) {
    const key = String(k ?? '').trim().slice(0, 64);
    if (!key) continue;
    if (Array.isArray(v)) {
      const cleaned = v.map((item) => String(item ?? '').trim()).filter(Boolean).slice(0, 12);
      if (cleaned.length) out[key] = cleaned;
    } else if (v != null) {
      const str = String(v).trim();
      if (str) out[key] = str.slice(0, 2000);
    }
  }
  return Object.keys(out).length > 0 ? out : null;
}

function formatSubmittedAnswers(
  rawAnswer: string,
  structuredAnswers: Record<string, string | string[]> | null,
  pendingQuestions?: readonly AskUserQuestionItem[],
): string {
  if (structuredAnswers) {
    if (Array.isArray(pendingQuestions) && pendingQuestions.length > 0) {
      return formatAskUserBatchAnswers(pendingQuestions, structuredAnswers);
    }
    return Object.entries(structuredAnswers)
      .map(([k, v]) => `- ${k}: ${Array.isArray(v) ? v.join(', ') : v}`)
      .join('\n');
  }
  return rawAnswer;
}

/** One sidebar-poll entry — the Redis presence shape (question|approval), the
 *  DB-persisted staged-action shape (confirmation), and the "Needs owner"
 *  persistent-inbox shape (owner_question). */
type PendingEntry = {
  chatId: string;
  title: string;
  kind: 'question' | 'approval' | 'confirmation' | 'owner_question';
  id: string;
  question: string;
  options: string[];
  optionDetails?: AskUserOptionDetail[];
  multiSelect?: boolean;
  questions?: AskUserQuestionItem[];
  tool?: string;
  ts: number;
  expiresAt?: number;
  /** Confirmations only (ticket f789d84e): the staged action LAPSED without a
   *  decision — render as a non-actionable expired trace, never Confirm/Cancel. */
  expired?: boolean;
  /** Confirmations only (ticket 7705fec2): still pending — the card persists
   *  until answered — but PAST the execution-freshness horizon: Confirm would
   *  refuse ("stale — re-stage"); render Dismiss + a re-stage hint instead. */
  stale?: boolean;
  /** Owner questions only (owner 2026-09-18 — "chats say waiting for my
   *  response but my inbox is empty"): the row is in the supervisor's
   *  first-responder window. Rendered as a muted "being answered by your
   *  supervisor" entry the owner CAN pre-empt; it surfaces as a normal
   *  question at `triageUntil` (ms epoch) if still open. */
  triaged?: boolean;
  triageUntil?: number;
  /** Confirmations only (SUP-1, public 05e880a): the rule that made this card
   *  ask — a user rule, a custom rule, the admin's policy or the content
   *  check. Absent = the built-in confirmation. */
  triggeredBy?: string;
  /** Confirmations only (G09): structured, sanitized approval preview (who,
   *  where, whatChanges, amount, reversible) built from the staged tool + args. */
  approvalPreview?: ApprovalPreview;
};

/**
 * The receipt of an owner-card execution (review 2026-09-25, WI-K follow-up).
 * The ONLY other writer of run_tool_receipts is the agent loop's tool_result
 * seam (coding/agent.ts) — so the dominant confirm path (the owner clicking
 * the sidebar / Management card) used to execute the staged pause/stop/send
 * with NO row, leaving the staged ok:false {staged:true} row as the last word
 * and telling every later reader the call was still parked. Now the card
 * execution mints the same receipt the loop would have: ok per the tool's
 * own envelope (a thrown execution = ok:false), runId null (no run owns it),
 * ids.confirmationId = the card, ids.ownerConfirmed:true — so get_run_receipts
 * pairs the staged row with its execution and follow-through / cross-wake
 * exoneration see owner-confirmed actions. Fire-and-forget, never throws;
 * skipped for anon- chats (no crossmodel_chats row to FK).
 *
 * INVARIANT — the web-probe receipt class is COLLECTOR-ONLY (WP-3, backlog
 * 2026-11-03 / review 66007a6e advisory A5). `extractReceipt` admits
 * `WEB_PROBE_RECEIPT_TOOLS_SET` (scrape_as_markdown, scrape_batch,
 * search_engine, web_pipe, youtube_pipe), and the agent seam deliberately
 * SKIPS recordRunReceiptAsync for that set (agent.ts:6262-6270): web tools are
 * the hottest tool class fleet-wide, its receipt is gate evidence for
 * observe_resource — never claim evidence — and keeping it out of
 * run_tool_receipts leaves every DB-reading pool untouched by construction.
 * This function is the ONE other writer, so it must uphold the same skip or a
 * hypothetical future stageable web tool would silently start writing rows
 * from the card path and break that invariant. UNREACHABLE TODAY (web tools
 * execute read-only through the ToolCache with no confirmation gate) — this is
 * a seam guard, not a live hole. If the platform ever makes a web tool
 * confirmation-staged, decide DELIBERATELY: keep the skip, or widen the
 * invariant in run-receipts.ts + agent.ts together — never let the two writers
 * drift.
 */
function recordConfirmedCardReceipt(row: { id: string; chatId: string; tool: string; args: unknown }, resultText: string): void {
  try {
    if (!row.chatId || row.chatId.startsWith('anon-') || row.chatId.startsWith('chatless-')) return;
    if (WEB_PROBE_RECEIPT_TOOLS_SET.has(row.tool)) return; // WP-3 collector-only invariant
    const draft = extractReceipt(row.tool, row.args, resultText, new Date());
    if (!draft) return;
    const receipt: ToolReceipt = {
      ...draft,
      id: randomUUID(),
      chatId: row.chatId,
      runId: null,
      ids: { ...draft.ids, confirmationId: row.id, ownerConfirmed: true },
    };
    recordRunReceiptAsync(receipt);
  } catch (err: any) {
    logger.warn(`confirmations: card receipt for ${row.tool} (${row.id}) not recorded: ${err?.message}`);
  }
}

export type ConfirmPendingOwnerResult =
  | { status: 'not_found' }
  | { status: 'already_resolved' }
  | { status: 'expired' }
  | { status: 'moot'; reason: string }
  | { status: 'ok'; result: any; receipt?: ExternalReceipt; summary: string; tool: string; chatId: string }
  | { status: 'failed'; error: string; summary: string; tool: string; chatId: string };

export type CancelPendingOwnerResult =
  | { status: 'not_found' }
  | { status: 'already_resolved' }
  | { status: 'ok'; summary: string; tool: string; chatId: string };

/**
 * Shared single execution path for owner-confirmed staged actions — used by
 * BOTH POST /confirmations/:id/confirm (Inbox click, ownerBrowser: true) and
 * verified-owner private-channel steering (owner-steering.ts, ownerBrowser:
 * false). Ownership, expiry, mootness, one-shot consume, receipts, and tool
 * policy checks run identically on every surface.
 */
export async function confirmPendingConfirmationForOwner(
  userId: string,
  confirmationId: string,
  opts: { ownerBrowser?: boolean } = {},
): Promise<ConfirmPendingOwnerResult> {
  const id = String(confirmationId || '');
  const row = await getPendingConfirmation(id);
  if (!row || row.userId !== userId) return { status: 'not_found' };
  if (row.status !== 'pending') return { status: 'already_resolved' };
  if (row.expiresAt.getTime() <= Date.now()) {
    // Stale-action safety (ticket 7705fec2): the card persisted until the
    // owner acted, but the staged args are past the execution-freshness
    // horizon — refuse to fire them, flip the row so it leaves WITH an
    // outcome, and let the client say "re-stage it in the chat".
    await resolvePendingConfirmation(id, 'expired');
    return { status: 'expired' };
  }
  // AGT-4: a saved-login reuse card is answered, not executed — a live
  // browser run is waiting on the row. The rail's Confirm = "Allow once"
  // (the in-chat card also offers "Always for this site"); Cancel below
  // = "Don't use". Category id: browser.saved_login_reuse.
  if (row.tool === 'browser.saved_login_reuse') {
    const { resolveSavedLoginConfirmation } = await import('./browser-agent/saved-login-consent');
    const r = await resolveSavedLoginConfirmation({ id, userId, decision: 'once' });
    return r.ok
      ? { status: 'ok', result: 'Allowed once — Digby is signing in.', summary: row.summary, tool: row.tool, chatId: row.chatId }
      : { status: 'already_resolved' };
  }
  // SUP-3: an agent's Slack / Teams reply that the approval rules held.
  // Confirm posts the STAGED text in the staged thread through the bot
  // (never the owner's personal Slack / Teams connection).
  if (row.tool === 'channel_agent.post_reply') {
    if (!(await resolvePendingConfirmation(id, 'consumed'))) return { status: 'already_resolved' };
    try {
      const { postHeldChannelReply } = await import('./channel-agents/channel-reply');
      const out = await postHeldChannelReply(userId, row.args);
      const receipt = extractExternalReceipt(row.tool, typeof out === 'string' ? out : JSON.stringify(out ?? ''));
      await recordConfirmationResult(id, { output: out, ...(receipt ? { receipt } : {}) });
      return { status: 'ok', result: out, ...(receipt ? { receipt } : {}), summary: row.summary, tool: row.tool, chatId: row.chatId };
    } catch (postErr: any) {
      const errMsg = String(postErr?.message ?? postErr);
      await recordConfirmationResult(id, { error: errMsg }, true);
      return { status: 'failed', error: errMsg, summary: row.summary, tool: row.tool, chatId: row.chatId };
    }
  }
  // SUP-6: a team agent's Slack post through the Digby bot that the
  // requester's approval rules held. Confirm posts the STAGED text through
  // the bot (never the requester's or the owner's personal Slack), after
  // re-checking the requester's access and the agent's channel.
  if (row.tool === 'team_agent.bot_post') {
    if (!(await resolvePendingConfirmation(id, 'consumed'))) return { status: 'already_resolved' };
    try {
      const { postTeamBotMessage } = await import('./named-agents/team/team-identity');
      const out = await postTeamBotMessage(userId, row.args);
      const receipt = extractExternalReceipt(row.tool, typeof out === 'string' ? out : JSON.stringify(out ?? ''));
      await recordConfirmationResult(id, { output: out, ...(receipt ? { receipt } : {}) });
      return { status: 'ok', result: out, ...(receipt ? { receipt } : {}), summary: row.summary, tool: row.tool, chatId: row.chatId };
    } catch (postErr: any) {
      const errMsg = String(postErr?.message ?? postErr);
      await recordConfirmationResult(id, { error: errMsg }, true);
      return { status: 'failed', error: errMsg, summary: row.summary, tool: row.tool, chatId: row.chatId };
    }
  }
  // SUP-7 (public ce4527f / PR #134): a call or text a run staged (send_sms /
  // place_phone_call), or a held reply to someone who texted the line
  // (sms_reply). Confirm executes the STAGED args through the telephony
  // gate, which re-runs every hard check (blocked numbers, opt-out, quiet
  // hours, caps) before dialling.
  if (row.tool === 'send_sms' || row.tool === 'place_phone_call' || row.tool === 'sms_reply') {
    if (!(await resolvePendingConfirmation(id, 'consumed'))) return { status: 'already_resolved' };
    try {
      const { executeConfirmedTelephonyTool } = await import('./telephony/outbound');
      const out = await executeConfirmedTelephonyTool(userId, row.tool, row.args, row.chatId, id);
      let refused: string | null = null;
      try { const env = JSON.parse(out); if (env?.ok === false) refused = String(env.message ?? 'Not sent.'); } catch { /* plain text = done */ }
      if (refused) {
        await recordConfirmationResult(id, { error: refused.slice(0, 400) }, true);
        return { status: 'failed', error: refused.slice(0, 400), summary: row.summary, tool: row.tool, chatId: row.chatId };
      }
      const receipt = extractExternalReceipt(row.tool, out);
      await recordConfirmationResult(id, { output: out.slice(0, 4000), ...(receipt ? { receipt } : {}) });
      return { status: 'ok', result: out.slice(0, 2000), ...(receipt ? { receipt } : {}), summary: row.summary, tool: row.tool, chatId: row.chatId };
    } catch (telErr: any) {
      const errMsg = String(telErr?.message ?? telErr);
      await recordConfirmationResult(id, { error: errMsg }, true);
      return { status: 'failed', error: errMsg, summary: row.summary, tool: row.tool, chatId: row.chatId };
    }
  }
  // Moot auto-resolve (ticket 3ce5f6d0 case A): the requested end state
  // already holds (e.g. the schedule disabled itself) — resolve WITH a
  // receipt; an owner click on a moot card never executes a no-op.
  const mootReason = await resolveConfirmationIfMoot(row as any).catch(() => null);
  if (mootReason) return { status: 'moot', reason: mootReason };
  if (!(await resolvePendingConfirmation(id, 'consumed'))) {
    return { status: 'already_resolved' }; // lost a race with another surface
  }
  try {
    // SUP-1 (public 05e880a): a card a user's approval RULE staged for a
    // connector write (gmail_send_email, slack_post_message,
    // calendar_create_event …), a mutating user-MCP tool or an ENG-9 plugin
    // tool (an unattended run's held action) executes through ITS own
    // executor — the owner's click is the human turn a send anchor keys on.
    // Everything else is a platform tool, exactly as before.
    const out = opts.ownerBrowser === true
      ? await executeConfirmedCard(userId, row)
      : await executeConfirmedCard(userId, row, { ownerBrowser: false });
    let receipt = extractExternalReceipt(row.tool, out);
    // G09: bounded live read-back audit for supported external writes (Calendar, Gmail draft, Asana task).
    // Strictly read-only, 4s timeout, fail-soft — never blocks or breaks confirmation.
    try {
      const { isAuditableExternalWriteTool, auditExternalWriteRecord } = await import('./chat-agent/external-record-audit');
      if (isAuditableExternalWriteTool(row.tool)) {
        const audit = await auditExternalWriteRecord({
          userId,
          tool: row.tool,
          args: (row.args && typeof row.args === 'object' && !Array.isArray(row.args) ? row.args : {}) as Record<string, unknown>,
          output: out,
        });
        if (audit.status === 'verified' || audit.status === 'mismatch') {
          if (receipt) {
            receipt = {
              ...receipt,
              ...(!receipt.url && audit.url ? { url: audit.url } : {}),
              verification: {
                status: audit.status,
                summary: audit.summary,
                ...(audit.mismatches?.length ? { mismatches: audit.mismatches } : {}),
                checkedAt: audit.checkedAt,
              },
            };
          } else {
            receipt = {
              label: row.tool === 'gmail_create_draft'
                ? 'Gmail draft'
                : row.tool === 'asana_create_task'
                  ? 'Asana task'
                  : 'Google Calendar event',
              ...(audit.url ? { url: audit.url } : {}),
              verification: {
                status: audit.status,
                summary: audit.summary,
                ...(audit.mismatches?.length ? { mismatches: audit.mismatches } : {}),
                checkedAt: audit.checkedAt,
              },
            };
          }
        }
      }
    } catch { /* fail-soft: confirmation already executed */ }
    await recordConfirmationResult(id, { output: out.slice(0, 4000), ...(receipt ? { receipt } : {}) });
    // The execution's receipt (review 2026-09-25): the card path is the
    // dominant confirm path and used to leave no row — see
    // recordConfirmedCardReceipt.
    recordConfirmedCardReceipt(row, out);
    // Ticket 0acd5691: confirming a card supersedes any stale queued
    // continuation round on this chat so it cannot race with or contradict
    // the action the owner just approved. Best-effort, never blocks confirm.
    if (row.chatId) {
      await import('./chat-agent/message-queue.service')
        .then((m) => m.cancelPendingContinuationsForChat(row.chatId))
        .catch(() => {});
    }
    return { status: 'ok', result: out.slice(0, 2000), ...(receipt ? { receipt } : {}), summary: row.summary, tool: row.tool, chatId: row.chatId };
  } catch (execErr: any) {
    const errMsg = String(execErr?.message ?? execErr);
    await recordConfirmationResult(id, { error: errMsg }, true);
    // A thrown execution is an ok:false receipt (the tools.ts catch-all
    // prose shape parseResult already treats as not-executed).
    recordConfirmedCardReceipt(row, `Tool ${row.tool} failed: ${errMsg}`);
    return { status: 'failed', error: errMsg, summary: row.summary, tool: row.tool, chatId: row.chatId };
  }
}

/** Shared single cancellation path for owner-dismissed staged actions. */
export async function cancelPendingConfirmationForOwner(
  userId: string,
  confirmationId: string,
): Promise<CancelPendingOwnerResult> {
  const id = String(confirmationId || '');
  const row = await getPendingConfirmation(id);
  if (!row || row.userId !== userId) return { status: 'not_found' };
  if (!(await resolvePendingConfirmation(id, 'cancelled'))) {
    return { status: 'already_resolved' };
  }
  return { status: 'ok', summary: row.summary, tool: row.tool, chatId: row.chatId };
}

/**
 * Execute ONE confirmed card's STAGED args as its owner (the owner's click is
 * the human turn). Routing by tool family (SUP-1):
 *   - staged note write → executeConfirmedNoteTool;
 *   - connector write → executeIntegrationTool with a fresh userTurnAt;
 *   - mutating user-MCP tool → user's MCP run executor;
 *   - plugin tool → instance plugin executor;
 *   - everything else → executeConfirmedPlatformTool.
 * Lazy imports throughout (each graph is heavy + cycle-prone).
 */
async function executeConfirmedCard(
  userId: string,
  row: { chatId: string; tool: string; args: unknown },
  opts: { ownerBrowser?: boolean } = {},
): Promise<string> {
  const { isNoteToolName } = await import('./notes/note-tool-schemas');
  if (isNoteToolName(row.tool)) {
    const { executeConfirmedNoteTool } = await import('./notes/note-tools');
    return executeConfirmedNoteTool(userId, row.chatId, row.tool, row.args);
  }
  const { isIntegrationTool } = await import('./coding/integration-tool-schema');
  if (isIntegrationTool(row.tool)) {
    const { executeIntegrationTool } = await import('./coding/coding-integrations');
    return executeIntegrationTool(userId, row.tool, row.args, { userTurnAt: new Date(), sessionId: row.chatId });
  }
  const { isUserMcpToolName } = await import('./user-mcp/user-mcp-tools');
  if (isUserMcpToolName(row.tool)) {
    const { loadUserMcpRunTools } = await import('./user-mcp/user-mcp.service');
    const mcp = await loadUserMcpRunTools(userId, { machine: false });
    if (!mcp || !mcp.names.has(row.tool)) throw new Error(`${row.tool} is no longer offered by any of your MCP servers (Account → Integrations → MCP servers)`);
    return mcp.execute(row.tool, row.args, { userTurnAt: new Date(), machineTriggered: false, sessionId: row.chatId, runId: null });
  }
  const { isUserCustomToolName } = await import('./custom-tools/custom-tool-names');
  if (isUserCustomToolName(row.tool)) {
    const { loadUserCustomRunTools } = await import('./custom-tools/custom-tools.service');
    const custom = await loadUserCustomRunTools(userId, { machine: false });
    if (!custom || !custom.names.has(row.tool)) throw new Error(`${row.tool} is no longer offered by any of your custom tools (Account → Integrations → Custom tools)`);
    return custom.execute(row.tool, row.args, { userTurnAt: new Date(), machineTriggered: false, sessionId: row.chatId, runId: null });
  }
  const { isPluginToolName } = await import('./plugins/plugin-tool-names');
  if (isPluginToolName(row.tool)) {
    const { loadRunPlugins } = await import('./plugins/run-plugins');
    const plugins = await loadRunPlugins({ withTools: true, machine: false, userId });
    if (!plugins?.tools || !plugins.tools.names.has(row.tool)) throw new Error(`${row.tool} is no longer offered by an enabled instance plugin`);
    return plugins.tools.execute(row.tool, row.args);
  }
  const { executeConfirmedPlatformTool } = await import('./platform/platform-tools');
  return executeConfirmedPlatformTool(
    { userId, sessionId: row.chatId, userTurnAt: new Date(), ownerBrowser: opts.ownerBrowser !== false, ownerConfirmed: true } as any,
    row.tool,
    row.args,
  );
}

class ConfirmationsController {
  /** POST /chats/:chatId/questions/:questionId { answer?, answers? } — resolve a chat ask_user. */
  async postChatQuestion(req: Request, res: Response) {
    try {
      const userId = req.user?.id;
      if (!userId) return res.status(401).json({ error: 'Authentication required' });
      const { chatId, questionId } = req.params;
      const rawAnswer = typeof req.body?.answer === 'string' ? req.body.answer : '';
      const structuredAnswers = parseStructuredAnswers(req.body?.answers);
      if (!rawAnswer.trim() && !structuredAnswers) return res.status(400).json({ error: 'answer is required' });
      const chat = await prisma.crossModelChat.findFirst({ where: { id: chatId, userId }, select: { id: true } });
      if (!chat) return res.status(404).json({ error: 'Chat not found' });
      let askedQuestion = '';
      let pendingQuestions: AskUserQuestionItem[] | undefined;
      try {
        const entry = (await readConfirmPendingForChats([chatId])).get(chatId);
        if (entry?.kind === 'question' && entry.id === questionId) {
          askedQuestion = entry.question;
          pendingQuestions = entry.questions;
        }
      } catch { /* best-effort — the resolve below is authoritative */ }
      const answer = formatSubmittedAnswers(rawAnswer, structuredAnswers, pendingQuestions);
      if (!answer.trim()) return res.status(400).json({ error: 'answer is required' });
      // Lazy import — the coding module graph is heavy + cycle-prone (the same
      // dynamic-import pattern digby.controller/digby.routes use).
      const { questionSession, resolveAnswer } = await import('./coding/question-registry');
      if (questionSession(questionId) === chatId) {
        let claimed = false;
        let resolvedOk = false;
        if (typeof claimQuestionResolution === 'function') {
          claimed = await claimQuestionResolution(questionId);
          if (!claimed) return res.json({ success: false, error: 'unknown_or_expired' });
        }
        try {
          if (!resolveAnswer(questionId, answer.slice(0, 8000))) {
            return res.json({ success: false, error: 'unknown_or_expired' });
          }
          resolvedOk = true;
          if (typeof clearConfirmPending === 'function') {
            await clearConfirmPending(chatId, questionId);
          }
        } finally {
          if (!resolvedOk && claimed && typeof releaseQuestionResolutionClaim === 'function') {
            await releaseQuestionResolutionClaim(questionId);
          }
        }
        await resolveOwnerQuestionsForChatAnswer({ chatId, userId, askedQuestion, answer: answer.slice(0, 8000) });
        await persistQuestionAnswerRow({ chatId, userId, questionId, question: askedQuestion, answer, answers: structuredAnswers, questions: pendingQuestions, origin: 'chat-card' });
        return res.json({ success: true });
      }
      const { getQuestionPendingSession, publishQuestionResolution } = await import('./coding/session-run-lock');
      const { markDurableResolved, loadDurablePending, currentIdForFingerprint } = await import('./coding/pending-durable');
      const pendingSession = await getQuestionPendingSession(questionId);
      if (pendingSession !== chatId) {
        const rec = await loadDurablePending('question', questionId).catch(() => null);
        if (!rec || rec.sessionId !== chatId) {
          return res.json({ success: false, error: 'unknown_or_expired' });
        }
        if (rec.status === 'answered') {
          const priorAnswer = typeof (rec as { resolution?: unknown }).resolution === 'string' && (rec as { resolution?: string }).resolution!.trim()
            ? (rec as { resolution?: string }).resolution!
            : answer;
          await persistQuestionAnswerRow({ chatId, userId, questionId, question: askedQuestion, answer: priorAnswer, answers: structuredAnswers, questions: pendingQuestions, origin: 'chat-card' });
          return res.json({ success: true });
        }
        if (rec.status !== 'pending') {
          return res.json({ success: false, error: 'unknown_or_expired' });
        }
        let claimed = false;
        let resolvedOk = false;
        if (typeof claimQuestionResolution === 'function') {
          claimed = await claimQuestionResolution(questionId);
          if (!claimed) return res.json({ success: false, error: 'unknown_or_expired' });
        }
        try {
          await markDurableResolved('question', questionId, 'answered', answer.slice(0, 8000));
          const currentId = rec.fingerprint
            ? await currentIdForFingerprint('question', rec.sessionId, rec.fingerprint).catch(() => null)
            : null;
          const published = await publishQuestionResolution(rec.sessionId, currentId ?? questionId, answer.slice(0, 8000));
          if (published === false) return res.status(503).json({ error: 'Could not deliver answer — please retry' });
          resolvedOk = true;
          if (typeof clearConfirmPending === 'function') {
            await clearConfirmPending(chatId, questionId);
          }
        } finally {
          if (!resolvedOk && claimed && typeof releaseQuestionResolutionClaim === 'function') {
            await releaseQuestionResolutionClaim(questionId);
          }
        }
        await resolveOwnerQuestionsForChatAnswer({ chatId, userId, askedQuestion, answer: answer.slice(0, 8000) });
        await persistQuestionAnswerRow({ chatId, userId, questionId, question: askedQuestion, answer, answers: structuredAnswers, questions: pendingQuestions, origin: 'chat-card' });
        return res.json({ success: true });
      }
      let claimed = false;
      let resolvedOk = false;
      if (typeof claimQuestionResolution === 'function') {
        claimed = await claimQuestionResolution(questionId);
        if (!claimed) return res.json({ success: false, error: 'unknown_or_expired' });
      }
      try {
        const published = await publishQuestionResolution(chatId, questionId, answer.slice(0, 8000));
        if (published === false) return res.status(503).json({ error: 'Could not deliver answer — please retry' });
        await markDurableResolved('question', questionId, 'answered', answer.slice(0, 8000)).catch(() => {});
        resolvedOk = true;
        if (typeof clearConfirmPending === 'function') {
          await clearConfirmPending(chatId, questionId);
        }
      } finally {
        if (!resolvedOk && claimed && typeof releaseQuestionResolutionClaim === 'function') {
          await releaseQuestionResolutionClaim(questionId);
        }
      }
      await resolveOwnerQuestionsForChatAnswer({ chatId, userId, askedQuestion, answer: answer.slice(0, 8000) });
      await persistQuestionAnswerRow({ chatId, userId, questionId, question: askedQuestion, answer, answers: structuredAnswers, questions: pendingQuestions, origin: 'chat-card' });
      return res.json({ success: true });
    } catch (err: any) {
      logger.error(`confirmations: postChatQuestion failed: ${err.message}`);
      return res.status(500).json({ error: err.message });
    }
  }

  /**
   * GET /confirmations/pending — every chat of the requesting user currently
   * blocked on a human, for the sidebar indicator. Lightweight by design
   * (polled every ~20s): one Prisma read + one MGET, all best-effort.
   */
  async getPendingConfirmations(req: Request, res: Response) {
    try {
      const userId = req.user?.id;
      if (!userId) return res.status(401).json({ error: 'Authentication required' });
      // Archived chats never ping the sidebar indicator: the chat-level
      // archivedAt stamp (owner 2026-09-08) plus the pre-existing
      // coding-satellite 'archived' status (reaper-parked sessions).
      const chats = await prisma.crossModelChat.findMany({
        where: { userId, archivedAt: null, NOT: { codingState: { status: 'archived' } } },
        select: { id: true, title: true },
      }).catch(() => [] as Array<{ id: string; title: string }>);
      const entries = await readConfirmPendingForChats(chats.map(c => c.id));
      const pending: PendingEntry[] = chats
        .filter(c => entries.has(c.id))
        .map(c => ({ chatId: c.id, title: c.title, ...entries.get(c.id)! }));
      // DB-persisted consequential-tool confirmations (platform-tools gate):
      // durable across deploys, confirmed inline from the sidebar card. A chat
      // can carry BOTH a Redis presence entry and staged actions — both render.
      // Persistent until answered (ticket 7705fec2): the listing has no time
      // cutoff — a row past the execution-freshness horizon still appears,
      // marked stale (Confirm would refuse; the card offers Dismiss instead).
      const staged = await listPendingConfirmationsForUser(userId).catch(() => []);
      const titleById = new Map(chats.map(c => [c.id, c.title] as const));
      for (const row of staged) {
        const stale = row.expiresAt.getTime() <= Date.now();
        const approvalPreview = buildApprovalPreview(
          row.tool,
          (row.args && typeof row.args === 'object' ? row.args : {}) as Record<string, unknown>,
        );
        pending.push({
          chatId: row.chatId,
          title: titleById.get(row.chatId) ?? 'Chat',
          kind: 'confirmation',
          id: row.id,
          question: row.summary,
          options: stale ? ['Dismiss'] : ['Confirm', 'Cancel'],
          tool: row.tool,
          ts: row.createdAt.getTime(),
          expiresAt: row.expiresAt.getTime(),
          approvalPreview,
          ...(stale ? { stale: true } : {}),
          // Cohesive chat (2026-09-28): who staged it (pending_confirmations
          // .origin) — informational for the client; every staged card renders
          // and needs its click. Legacy rows (NULL origin) carry no flag.
          ...(row.origin === 'machine' ? { machine: true } : row.origin === 'user' ? { machine: false } : {}),
          ...(typeof (row as any).triggeredBy === 'string' && (row as any).triggeredBy ? { triggeredBy: (row as any).triggeredBy } : {}),
        });
      }
      // Expired-recently trace (ticket f789d84e): staged actions that lapsed
      // without a decision stay visible (marked, non-actionable) for a short
      // window instead of vanishing silently while the agent still cites them.
      const lapsed = await listRecentlyExpiredConfirmationsForUser(userId).catch(() => []);
      for (const row of lapsed) {
        pending.push({
          chatId: row.chatId,
          title: titleById.get(row.chatId) ?? 'Chat',
          kind: 'confirmation',
          id: row.id,
          question: row.summary,
          options: [],
          tool: row.tool,
          ts: row.createdAt.getTime(),
          expiresAt: row.expiresAt.getTime(),
          expired: true,
        });
      }
      // "Needs owner" persistent inbox (ticket 7705fec2): questions an agent
      // run flagged with flag_owner_question. They NEVER expire, so they
      // persist in the sidebar rail + Management inbox until answered or
      // dismissed via the /owner-questions endpoints.
      // Review 2026-09-13 issue 11: supervisor-first triage — rows still in
      // the supervisor's triage window used to be HIDDEN here (they reached
      // the rail only when the SLA elapsed unanswered). Owner 2026-09-18: lanes
      // kept writing "waiting for the owner" about those rows while the inbox
      // showed nothing, so the owner could not tell a real wait from a lane's
      // wording. They are listed WITH `triaged: true` + `triageUntil` now — the
      // UI renders them as a muted "being answered by your supervisor" block
      // (still answerable to pre-empt) and keeps them out of the needs-you count.
      const ownerQuestions = await listOpenOwnerQuestionsForUser(userId, { includeTriaged: true }).catch(() => []);
      // Typed options (remediation P2 N3): rendered as numbered quick-pick
      // buttons on the card — the clicked label posts through the normal
      // answer endpoint, where matchAnswerToOption stamps chosenOption.
      // Tolerant seam: suites partially mock owner-questions, so a missing
      // parseStoredOptions degrades to "no options", never a 500.
      const oqMod = await import('./platform/owner-questions').catch(() => null as any);
      const parseOptions: (raw: unknown) => Array<{ id: string; label: string; consequence?: string; resolves?: boolean; requiresText?: boolean }> =
        typeof oqMod?.parseStoredOptions === 'function' ? oqMod.parseStoredOptions : () => [];
      // Cost-of-delay + default-answer lines (P7 S2b) — same tolerant seam.
      const costOfDelay: (q: any) => string =
        typeof oqMod?.renderCostOfDelay === 'function' ? oqMod.renderCostOfDelay : () => '';
      // Ticket 26786762: delivered-credential previews (masked, owner-scoped)
      // so the card can render a Reveal/Copy affordance per secret. Tolerant
      // seam — a missing module or table hides the affordance, never errors.
      const oqSecrets: any = await import('./platform/owner-question-secrets').catch(() => null as any);
      const secretPreviewsFor = async (q: any): Promise<Array<{ ordinal: number; label: string; preview: string }>> => {
        if (!oqSecrets || typeof oqSecrets.listQuestionSecretPreviews !== 'function') return [];
        try { return await oqSecrets.listQuestionSecretPreviews(prisma, userId, q.id); } catch { return []; }
      };
      for (const row of ownerQuestions) {
        const typedOptions = parseOptions((row as any).options);
        const delayBlock = costOfDelay(row as any); // '' unless the flagger set idleUsdPerDay / a default pair
        // Todo 77c88942 item 2: a credential gate tells the card the ask shape —
        // answer text can never resolve it; the key must land via the card's key
        // field, store_secret or the Account UI (ticket 238c9e2a — the same
        // three channels the backend gate lifts on).
        const needsCredential = String((row as any).expectedAnswerType ?? '').startsWith('credential');
        // Ticket 1b1c41bc: a console-action card — the UI renders it fully
        // expanded (the payload must be visible + copyable, never collapsed).
        // Tolerant seam like parseOptions above.
        const isConsoleAction =
          typeof oqMod?.parseStoredConsoleAction === 'function' && !!oqMod.parseStoredConsoleAction((row as any).consoleAction);
        // Ticket 26786762: the masked previews of delivered credentials.
        const secretPreviews = await secretPreviewsFor(row);
        pending.push({
          chatId: row.chatId,
          title: titleById.get(row.chatId) ?? 'Chat',
          kind: 'owner_question',
          id: row.id,
          question: (typedOptions.length
            ? `${row.question}\n${typedOptions.map((o, i) => `${i + 1}. ${o.label}${o.consequence ? ` — ${o.consequence}` : ''}`).join('\n')}`
            : row.question) + delayBlock,
          options: typedOptions.map((o) => o.label),
          ts: row.createdAt.getTime(),
          ...(needsCredential ? { needsCredential: true } : {}),
          // Ticket 60370488: which options are only a PREFIX to the answer —
          // the owner must add their own words or the card will not resolve.
          // Sent as labels (the same key the quick-pick buttons post) so the
          // card can prompt for the text instead of offering a silent one-tap.
          ...(() => {
            const needText = typedOptions.filter((o) => o.requiresText === true).map((o) => o.label);
            return needText.length ? { optionsRequiringText: needText } : {};
          })(),
          ...(isConsoleAction ? { consoleAction: true } : {}),
          // 2026-10-20: the flagger's context (what it tried, the policy /
          // steps the owner needs) was never owner-visible — the card and the
          // Telegram DM carried the question alone, so "the read-only policy
          // I sent" could sit in context unseen while the owner replied "i
          // never got the json policy". Scrubbed at flag time
          // (redactInboundSecrets + echoScrub), clipped to the flag-time cap.
          ...(typeof (row as any).context === 'string' && String((row as any).context).trim()
            ? { context: String((row as any).context).slice(0, 4000) } : {}),
          // Ticket f3a69ed3 (defect 1): a recorded owner reply on this OPEN
          // card — the owner's words + the one-line reason they did not
          // resolve + where they went — rendered back ON the card instead of
          // bouncing to a toast. Same tolerant seam as parseOptions above.
          ...(() => {
            const rec = typeof oqMod?.parseOwnerRecordedReply === 'function' && row.status === 'open' && (row as any).answer
              ? oqMod.parseOwnerRecordedReply((row as any).answer)
              : null;
            if (!rec) return {};
            return {
              recordedReply: {
                text: rec.text.slice(0, 1000),
                receivedAt: rec.receivedAt || null,
                reason: rec.reason,
                delivered: rec.woken
                  ? 'sent into the asking chat and the agent was woken with it'
                  : 'sent into the asking chat as context',
                ...(rec.legacy ? { legacy: true } : {}),
              },
            };
          })(),
          ...((typeof oqMod?.parseReplacedReplyFold === 'function' && oqMod.parseReplacedReplyFold(row.question))
            ? { priorReplyFold: oqMod.parseReplacedReplyFold(row.question) } : {}), ...(secretPreviews.length ? { secrets: secretPreviews } : {}),
          ...((row as any).triaged === true
            ? { triaged: true, ...((row as any).triageUntil ? { triageUntil: new Date((row as any).triageUntil).getTime() } : {}) }
            : {}),
        });
      }
      return res.json({ pending });
    } catch (err: any) {
      logger.error(`confirmations: getPendingConfirmations failed: ${err.message}`);
      return res.status(500).json({ error: err.message });
    }
  }

  /**
   * POST /confirmations/:confirmationId/confirm — execute a staged action the
   * OWNER clicked Confirm on. The consumed DB row IS the confirmation (the
   * user-turn anchor's UI equivalent: only the authenticated owner can reach
   * this, and the one-shot status flip lands before dispatch so a double-click
   * or a simultaneous model re-call can never execute the action twice).
   * Executes the STORED args — the client supplies nothing but the id.
   */
  async postConfirmationConfirm(req: Request, res: Response) {
    try {
      const userId = req.user?.id;
      if (!userId) return res.status(401).json({ error: 'Authentication required' });
      const id = String(req.params.confirmationId || '');
      const r = await confirmPendingConfirmationForOwner(userId, id, { ownerBrowser: true });
      if (r.status === 'not_found') return res.status(404).json({ error: 'Confirmation not found' });
      if (r.status === 'already_resolved') return res.json({ success: false, error: 'already_resolved' });
      if (r.status === 'expired') return res.json({ success: false, error: 'expired' });
      if (r.status === 'moot') return res.json({ success: false, error: 'moot', reason: r.reason });
      if (r.status === 'failed') return res.json({ success: false, error: r.error });
      return res.json({ success: true, result: r.result, ...(r.receipt ? { receipt: r.receipt } : {}) });
    } catch (err: any) {
      logger.error(`confirmations: postConfirmationConfirm failed: ${err.message}`);
      return res.status(500).json({ error: err.message });
    }
  }

  /** POST /confirmations/:confirmationId/cancel — discard a staged action. */
  async postConfirmationCancel(req: Request, res: Response) {
    try {
      const userId = req.user?.id;
      if (!userId) return res.status(401).json({ error: 'Authentication required' });
      const id = String(req.params.confirmationId || '');
      const r = await cancelPendingConfirmationForOwner(userId, id);
      if (r.status === 'not_found') return res.status(404).json({ error: 'Confirmation not found' });
      if (r.status === 'already_resolved') return res.json({ success: false, error: 'already_resolved' });
      return res.json({ success: true });
    } catch (err: any) {
      logger.error(`confirmations: postConfirmationCancel failed: ${err.message}`);
      return res.status(500).json({ error: err.message });
    }
  }

  /**
   * POST /owner-questions/:id/answer { answer } — the owner answered a flagged
   * "Needs owner" question (ticket 7705fec2). Ownership-scoped; the service
   * flips open → answered and posts the answer back into the originating
   * chat's transcript (best-effort) so the agent sees it next turn.
   */
  async postOwnerQuestionAnswer(req: Request, res: Response) {
    try {
      const userId = req.user?.id;
      if (!userId) return res.status(401).json({ error: 'Authentication required' });
      const id = String(req.params.id || '');
      const answer = typeof req.body?.answer === 'string' ? req.body.answer : '';
      if (!answer.trim()) return res.status(400).json({ error: 'answer is required' });
      // Ticket ad4fae90: the card's dedicated secret input sets credentialPaste —
      // the owner's explicit "this text IS the key" intent, honored by the vault
      // leg without shape guessing. Only an authenticated owner request can set
      // it (this route IS the owner surface), and the service only honors it on
      // a credential-gated row.
      const credentialPaste = req.body?.credentialPaste === true;
      // Ticket 60370488: the owner's typed draft, submitted ALONGSIDE a clicked
      // option. Before this the option click posted the label alone, so any
      // text the owner had typed was silently dropped — and an ask that needed
      // pasted evidence resolved with none. Redacted downstream like any owner
      // text; ignored when the answer already carries it.
      const note = typeof req.body?.note === 'string' ? req.body.note : '';
      const r = await answerOwnerQuestion(id, userId, answer, { credentialPaste, ...(note ? { note } : {}) });
      if (r === 'not_found') return res.status(404).json({ error: 'Question not found' });
      // Todo 77c88942 item 2: a credential gate refused the text answer — the
      // row stays OPEN and the reply is recorded as a counter-question. Tell
      // the card the truth (ticket 238c9e2a: the gate opens only when the key
      // is stored — the card's key field, store_secret or the Account UI)
      // instead of the misleading blanket not_open.
      if (r === 'credential_pending') return res.json({ success: false, error: 'credential_pending', message: 'This question needs a credential — the reply was recorded, but the gate opens only when the key is stored (the card\'s key field, store_secret or Account → Coding credentials), never from answer text. The question stays open.' });
      // Todo 0dd7d3f2: a choice/yes_no gate got text that doesn't match an
      // option — the reply WAS delivered to the asking chat as conversation;
      // only the card resolution is refused. The old code conflated this with
      // credential_pending, so the Inbox showed the credential banner on
      // non-credential cards (specimen oq_17b85b72) and the owner's draft
      // never cleared.
      // 2026-10-20: the credential branch answers reply_recorded too when the
      // owner typed WORDS (not the key) — the asking lane is woken to answer on
      // the card; the gate still needs the key through the key field.
      if (r === 'reply_recorded') return res.json({ success: false, error: 'reply_recorded', message: 'Sent to the chat as a reply — the asking chat is being woken with it (ticket c1714329): the reply is delivered and the lane acts on any instruction in your words, even though the card stays open until it gets the answer shape it declared: an option pick, a yes/no ruling, or the key through the key field, which you can do right on the card.' });
      // Ticket ad4fae90 / post-merge review F-A: the paste resolved the question
      // (the gate lifted — possibly from a PRE-EXISTING credential) but this
      // answer stored NOTHING (preset-managed key, size limit, kill switch).
      // success:true clears the card; pasteRefused:true makes the toast honest
      // so the owner knows the vault kept the old value.
      if (r === 'ok_paste_refused') return res.json({ success: true, pasteRefused: true, message: 'The question was resolved, but the pasted value was NOT stored — the vault refused it (the key may be managed by an Account preset, over the size limit, or vaulting is disabled). A previously stored key still governs; to replace it use Account → Coding → Credentials.' });
      // Ticket 60370488: the picked option is only a PREFIX and the answer
      // carried none of the owner's own text, so the card did NOT resolve.
      // Without this branch it fell through to the blanket not_open and the
      // card told the owner the opposite of the truth.
      if ((r as string) === 'payload_required') return res.json({ success: false, error: 'payload_required', message: 'Recorded, but that option is only a prefix — it needs your own text as well, so the question stays open. Type your answer in the box, then pick the option again (or pick a different option).' });
      if (r !== 'ok') return res.json({ success: false, error: 'not_open' });
      return res.json({ success: true });
    } catch (err: any) {
      logger.error(`confirmations: postOwnerQuestionAnswer failed: ${err.message}`);
      return res.status(500).json({ error: err.message });
    }
  }

  /** POST /owner-questions/:id/dismiss — "stop raising this" (ticket 7705fec2). */
  async postOwnerQuestionDismiss(req: Request, res: Response) {
    try {
      const userId = req.user?.id;
      if (!userId) return res.status(401).json({ error: 'Authentication required' });
      const id = String(req.params.id || '');
      const r = await dismissOwnerQuestion(id, userId);
      if (r === 'not_found') return res.status(404).json({ error: 'Question not found' });
      if (r !== 'ok') return res.json({ success: false, error: 'not_open' });
      return res.json({ success: true });
    } catch (err: any) {
      logger.error(`confirmations: postOwnerQuestionDismiss failed: ${err.message}`);
      return res.status(500).json({ error: err.message });
    }
  }

  /**
   * POST /owner-questions/:id/secrets/:ordinal/reveal — ticket 26786762: the
   * owner reveals ONE credential a card delivered. Owner-scoped by (id,
   * userId, ordinal): a row filed for another owner never resolves, and no
   * agent surface calls this (REST + authenticate only). 200 {value} on
   * success; 404 not_found (wrong owner / wrong ordinal / no such row);
   * 200 {error:'unreadable'} when the stored value no longer decrypts
   * (JWT_SECRET rotated since delivery — the card text still stands).
   */
  async postOwnerQuestionSecretReveal(req: Request, res: Response) {
    try {
      const userId = req.user?.id;
      if (!userId) return res.status(401).json({ error: 'Authentication required' });
      const id = String(req.params.id || '');
      const ordinal = parseInt(String(req.params.ordinal || ''), 10);
      if (!Number.isFinite(ordinal) || ordinal < 1) return res.status(400).json({ error: 'Bad ordinal' });
      const oqSecrets: any = await import('./platform/owner-question-secrets').catch(() => null as any);
      if (!oqSecrets || typeof oqSecrets.revealQuestionSecret !== 'function') {
        return res.status(404).json({ error: 'Not found' });
      }
      const r = await oqSecrets.revealQuestionSecret(prisma, userId, id, ordinal);
      if (!r.ok) {
        if (r.reason === 'unreadable') return res.json({ error: 'unreadable' });
        return res.status(404).json({ error: 'Not found' });
      }
      // The response body IS the credential — never let a shared cache or
      // intermediate store it (review advisory 6).
      res.set('Cache-Control', 'no-store');
      return res.json({ ordinal: r.ordinal, label: r.label, value: r.value });
    } catch (err: any) {
      logger.error(`confirmations: postOwnerQuestionSecretReveal failed: ${err.message}`);
      return res.status(500).json({ error: err.message });
    }
  }
}

const confirmationsController = new ConfirmationsController();
export default confirmationsController;

/**
 * SUP-7 telephony — the cross-module OPERATIONS telephony delegates to. Thin
 * wrappers over machinery that already exists (nothing re-implemented), kept
 * in one replaceable object so the routing, the outbound gate and the voice
 * pipeline are testable with every seam mocked, and so heavy graphs load only
 * when used (dynamic imports):
 *
 *   chats        crossmodel.service createChat (never ghost), marked with the
 *                agent's namedAgentId for an agent line — the SUP-2 runtime,
 *                memory, rules and activity feed apply;
 *   notes        an assistant-role row with metadata.kind (the control-note
 *                idiom: the call / text transcript cards);
 *   runs         platform.service sendChatMessage, origin 'webhook', delivery
 *                'queue' (the AGT-2 inbound idiom): a machine run — it can never
 *                confirm an approval, and anything consequential stages a card;
 *   inbox        platform/owner-questions flagOwnerQuestion (called, never
 *                edited) — the owner's inbox cards;
 *   approvals    the SUP-1 gate (evaluateActionRules / stageRuleConfirmation /
 *                consumeRuleConfirmation);
 *   speech       the ASR / TTS seats (speech.ts), sovereign → the self-hosted
 *                first leg only, like the meeting audio fallback;
 *   model        the utility seat (utilityChat) for the short voice turn.
 */

import prisma from '../../../config/database';
import logger from '../../../utils/logger';
import type { RuleGateContext, RuleEvaluation } from '../action-rules/action-gate';

export type PhoneNoteKind = 'phone_call' | 'phone_text' | 'phone_notice';

export interface TelephonyOps {
  createChat(input: { ownerId: string; title: string; agentId: string | null }): Promise<string>;
  chatUsable(chatId: string, ownerId: string): Promise<boolean>;
  postNote(input: { ownerId: string; chatId: string; content: string; kind: PhoneNoteKind; extra?: Record<string, unknown> }): Promise<boolean>;
  queueRun(input: { ownerId: string; chatId: string; content: string }): Promise<'started' | 'queued' | 'refused'>;
  flagInbox(input: { ownerId: string; chatId: string; question: string; context: string; options?: Array<{ id: string; label: string }> }): Promise<{ ok: boolean; id?: string }>;
  evaluate(ctx: RuleGateContext, tool: string, args: any, builtin: 'allow' | 'ask'): Promise<RuleEvaluation>;
  stage(ctx: RuleGateContext, tool: string, args: any, summary: string, triggeredBy: string | undefined): Promise<string>;
  consume(ctx: RuleGateContext, tool: string, confirmationId: string): Promise<{ ok: true; args: any } | { ok: false; message: string }>;
  transcribe(audioWav: Buffer, filename: string): Promise<string>;
  synthesize(text: string): Promise<{ audio: Buffer; mimeType: string }>;
  model(messages: Array<{ role: string; content: string }>, opts: { maxTokens: number; timeoutMs: number }): Promise<string>;
  ownerTimeZone(ownerId: string): Promise<string>;
  ownerLocale(ownerId: string): Promise<'en-CA' | 'fr-CA'>;
  agentMemory(agentId: string, ownerId: string, channelOnly: boolean): Promise<string[]>;
  spendCapOk(ownerId: string): Promise<boolean>;
}

const defaults: TelephonyOps = {
  async createChat({ ownerId, title, agentId }) {
    const crossModelService = (await import('../crossmodel.service')).default;
    const chat = await crossModelService.createChat(ownerId, title, 'auto', null, false);
    await (prisma as any).crossModelChat.updateMany({
      where: { id: chat.id, userId: ownerId },
      data: { ...(agentId ? { namedAgentId: agentId } : {}), titlePinned: true, title, ghostMode: false },
    });
    return chat.id;
  },

  async chatUsable(chatId, ownerId) {
    const chat = await (prisma as any).crossModelChat.findFirst({ where: { id: chatId, userId: ownerId }, select: { archivedAt: true, ghostMode: true } });
    return !!chat && !chat.archivedAt && !chat.ghostMode;
  },

  async postNote({ ownerId, chatId, content, kind, extra }) {
    try {
      const chat = await (prisma as any).crossModelChat.findFirst({ where: { id: chatId, userId: ownerId }, select: { id: true, ghostMode: true } });
      if (!chat || chat.ghostMode) return false;
      await (prisma as any).crossModelMessage.create({ data: { chatId, role: 'assistant', content, metadata: { kind, origin: 'agent', ...(extra ?? {}) } } });
      await (prisma as any).crossModelChat.updateMany({ where: { id: chatId, userId: ownerId }, data: { updatedAt: new Date() } }).catch(() => undefined);
      return true;
    } catch (err: any) {
      logger.warn(`telephony: note (${kind}) into chat ${chatId.slice(0, 8)} failed: ${err?.name ?? 'error'}`);
      return false;
    }
  },

  async queueRun({ ownerId, chatId, content }) {
    try {
      const platform = await import('../platform/platform.service');
      const res: any = await platform.sendChatMessage({ userId: ownerId, chatId, content, origin: { kind: 'webhook' }, delivery: 'queue' } as any);
      return res?.delivery === 'started' ? 'started' : 'queued';
    } catch (err: any) {
      logger.warn(`telephony: run refused for chat ${chatId.slice(0, 8)}: ${err?.statusCode ?? err?.name ?? 'error'}`);
      return 'refused';
    }
  },

  async flagInbox({ ownerId, chatId, question, context, options }) {
    try {
      const { flagOwnerQuestion } = await import('../platform/owner-questions');
      const r: any = await flagOwnerQuestion({
        chatId, userId: ownerId, question: question.slice(0, 300), context: context.slice(0, 1_800),
        ...(options && options.length >= 2 ? { options } : { optionalAsk: true }),
        // Addressed to the OWNER by construction (a caller / texter asked them), so
        // it never goes to a supervisor's first-responder triage.
        machineTriggered: false,
      } as any);
      if ((r?.kind === 'created' || r?.kind === 'deduped') && r.question?.id) return { ok: true, id: String(r.question.id) };
      return { ok: false };
    } catch (err: any) {
      logger.warn(`telephony: inbox card failed: ${err?.name ?? 'error'}`);
      return { ok: false };
    }
  },

  async evaluate(ctx, tool, args, builtin) {
    const { evaluateActionRules } = await import('../action-rules/action-gate');
    return evaluateActionRules(ctx, tool, args, builtin);
  },

  async stage(ctx, tool, args, summary, triggeredBy) {
    const { stageRuleConfirmation } = await import('../action-rules/action-gate');
    return stageRuleConfirmation(ctx, tool, args, summary, triggeredBy);
  },

  async consume(ctx, tool, confirmationId) {
    const { consumeRuleConfirmation } = await import('../action-rules/action-gate');
    return consumeRuleConfirmation(ctx, tool, confirmationId);
  },

  async transcribe(audioWav, filename) {
    const speech = await import('../speech');
    // PORT NOTE (G4): public imports config/model-profile (sovereign profile);
    // production stubs it (utils/telemetry/config.ts isSovereignProfile → false).
    const { isSovereignProfile } = await import('../../../utils/telemetry/config');
    return speech.transcribeAudio(audioWav, filename, 'audio/wav', { ghost: isSovereignProfile() });
  },

  async synthesize(text) {
    const speech = await import('../speech');
    // PORT NOTE (G4): as above — production's isSovereignProfile stub (utils/telemetry/config).
    const { isSovereignProfile } = await import('../../../utils/telemetry/config');
    const r = await speech.textToSpeech(text, undefined, { ghost: isSovereignProfile(), format: 'wav' });
    return { audio: r.audio, mimeType: r.mimeType };
  },

  async model(messages, opts) {
    const { utilityChat } = await import('../../../utils/utility-llm');
    return utilityChat(messages, { maxTokens: opts.maxTokens, temperature: 0.3, timeout: opts.timeoutMs, contentOnly: true });
  },

  async ownerTimeZone(ownerId) {
    const { ownerTimeZone } = await import('../named-agents/proactive/proactive-pass');
    return (await ownerTimeZone(ownerId)).tz;
  },

  async ownerLocale(ownerId) {
    const { loadUserUiLocale } = await import('../ui-locale');
    return (await loadUserUiLocale(ownerId)) === 'fr-CA' ? 'fr-CA' : 'en-CA';
  },

  async agentMemory(agentId, ownerId, channelOnly) {
    const { loadAgentMemoryForPrompt } = await import('../named-agents/named-agent-memory');
    return loadAgentMemoryForPrompt(agentId, ownerId, { channelOnly });
  },

  async spendCapOk(ownerId) {
    try {
      const user = await (prisma as any).user.findUnique({ where: { id: ownerId }, select: { id: true, role: true, email: true } });
      if (!user) return false;
      const { assertWithinDailySpendCap } = await import('../org/spend-cap.service');
      await assertWithinDailySpendCap(user as any);
      return true;
    } catch (err: any) {
      const { isSpendCapError } = await import('../org/spend-cap.service').catch(() => ({ isSpendCapError: () => false }));
      return !(isSpendCapError as any)(err);
    }
  },
};

let current: TelephonyOps = defaults;

export function ops(): TelephonyOps {
  return current;
}

/** Tests only: replace some seams (null restores every default). */
export function __setTelephonyOpsForTests(over: Partial<TelephonyOps> | null): void {
  current = over ? { ...defaults, ...over } : defaults;
}

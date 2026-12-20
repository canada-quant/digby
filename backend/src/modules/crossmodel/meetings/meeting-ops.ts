/**
 * SUP-4 meetings — the cross-module OPERATIONS the meetings code delegates to.
 * Thin wrappers over machinery that already exists (nothing re-implemented),
 * kept apart so the service, pump and finalize logic are testable against a
 * fake database with these seams mocked, and so the heavy graphs load only
 * when used (dynamic imports):
 *
 *   meeting chat     crossmodel.service createChat (filed into the owner's
 *                    hidden User Space like any new chat) marked with the
 *                    agent's namedAgentId — so the SUP-2 runtime, memory,
 *                    rules and activity feed apply to it. Never a ghost chat.
 *   notes            an assistant-role row with metadata.kind (the control-note
 *                    idiom) — transcript checkpoints, the summary, notices.
 *   question runs    platform.service sendChatMessage with origin 'webhook'
 *                    and delivery 'queue' (the AGT-2 inbound idiom): the busy
 *                    chat's queue, the run gate of a paused agent, the
 *                    machine-run rules. The answer comes back through the
 *                    chat-agent finalize → meeting-answer.ts.
 *   email            Digby's own email sender (sendDigbyEmail).
 *   audit            the platform's activities rows, resource 'named_agents',
 *                    so the agent's activity feed shows meeting lifecycle.
 */

import prisma from '../../../config/database';
import logger from '../../../utils/logger';

export type MeetingNoteKind = 'meeting_transcript' | 'meeting_summary' | 'meeting_notice' | 'meeting_answer';

/** Activity-table audit (resource 'named_agents'; the agent feed reads it). Never throws, never carries content. */
export async function auditMeeting(ownerId: string, action: string, metadata: Record<string, unknown>): Promise<void> {
  try {
    await prisma.activity.create({ data: { userId: ownerId, action, resource: 'named_agents', metadata: metadata as any } });
  } catch (err: any) {
    logger.warn(`meetings: audit write failed (${action}): ${err?.message ?? err}`);
  }
}

export function meetingChatTitle(agent: { name: string; emoji?: string | null }, title: string, platformLabel: string): string {
  const what = title.trim() || `${platformLabel} meeting`;
  return `${agent.emoji ? `${agent.emoji} ` : ''}${agent.name} · ${what}`.slice(0, 120);
}

/** Create the meeting chat: an ordinary chat owned by the agent (namedAgentId), title pinned, never ghost. */
export async function createMeetingChat(ownerId: string, agent: { id: string; name: string; emoji?: string | null }, title: string): Promise<string> {
  const crossModelService = (await import('../crossmodel.service')).default;
  const chat = await crossModelService.createChat(ownerId, title, 'auto', null, false);
  await prisma.crossModelChat.updateMany({
    where: { id: chat.id, userId: ownerId },
    data: { namedAgentId: agent.id, titlePinned: true, title, ghostMode: false },
  });
  return chat.id;
}

/** Post a note into a chat the owner owns (never into a ghost chat). Returns false when it was not written. */
export async function postChatNote(opts: { ownerId: string; chatId: string; content: string; kind: MeetingNoteKind; meetingId: string; extra?: Record<string, unknown> }): Promise<boolean> {
  try {
    const chat = await prisma.crossModelChat.findFirst({ where: { id: opts.chatId, userId: opts.ownerId }, select: { id: true, ghostMode: true } });
    if (!chat || chat.ghostMode) return false;
    await prisma.crossModelMessage.create({
      data: { chatId: opts.chatId, role: 'assistant', content: opts.content, metadata: { kind: opts.kind, meetingId: opts.meetingId, origin: 'agent', ...(opts.extra ?? {}) } as any },
    });
    await prisma.crossModelChat.updateMany({ where: { id: opts.chatId, userId: opts.ownerId }, data: { updatedAt: new Date() } }).catch(() => undefined);
    return true;
  } catch (err: any) {
    logger.warn(`meetings: note (${opts.kind}) into chat ${opts.chatId.slice(0, 8)} failed: ${err?.message ?? err}`);
    return false;
  }
}

/** Hand a framed question to the agent's meeting chat (queued behind a run in progress). */
export async function sendQuestionRun(opts: { ownerId: string; chatId: string; content: string }): Promise<'started' | 'queued' | 'refused'> {
  try {
    const platform = await import('../../digby/platform/platform.service');
    const res: any = await platform.sendChatMessage({ userId: opts.ownerId, chatId: opts.chatId, content: opts.content, origin: { kind: 'webhook' }, delivery: 'queue' });
    return res?.delivery === 'started' ? 'started' : 'queued';
  } catch (err: any) {
    logger.warn(`meetings: question run refused for chat ${opts.chatId.slice(0, 8)}: ${err?.message ?? err}`);
    return 'refused';
  }
}

/** Email the owner AS Digby. Never throws. */
export async function emailOwner(opts: { to: string; subject: string; text: string; chatId?: string }): Promise<{ ok: boolean; error?: string }> {
  try {
    const { sendDigbyEmail } = await import('../email/digby-email.service');
    const r = await sendDigbyEmail({ to: opts.to, subject: opts.subject, text: opts.text } as any, { sessionId: opts.chatId });
    return r.ok ? { ok: true } : { ok: false, error: (r as any).error };
  } catch (err: any) {
    return { ok: false, error: String(err?.message ?? err).slice(0, 200) };
  }
}

/** Is the SUP-1 gate happy for this text to go into the meeting chat? (public_post + its content check). */
export async function publicPostAllowed(opts: { ownerId: string; chatId: string; meetingLabel: string; text: string }): Promise<{ allowed: boolean; why: string | null }> {
  try {
    const { evaluateActionRules } = await import('../action-rules/action-gate');
    const ev = await evaluateActionRules(
      { userId: opts.ownerId, sessionId: opts.chatId, machineTriggered: true },
      'meeting_chat_post',
      { meeting: opts.meetingLabel, text: opts.text },
      'allow',
    );
    return ev.decision === 'allow' ? { allowed: true, why: null } : { allowed: false, why: (ev.triggeredBy ?? ev.source ?? 'held for review').slice(0, 300) };
  } catch (err: any) {
    // Fail CLOSED: an answer the gate could not judge is not posted.
    return { allowed: false, why: `the approval check was unavailable (${String(err?.message ?? err).slice(0, 80)})` };
  }
}

/** Speech-to-text for one audio segment (the gated fallback). Sovereign → self-hosted first leg only. */
export async function transcribeSegment(buf: Buffer, mime: string): Promise<Array<{ speaker: string | null; text: string; offsetMs: number }>> {
  const speech = await import('../speech');
  const { isSovereignProfile } = await import('../../../config/model-profile');
  const r = await speech.transcribeAudioDetailed(buf, 'meeting-segment.webm', mime || 'audio/webm', { ghost: isSovereignProfile(), diarize: {} });
  if (r.segments && r.segments.length) {
    return r.segments.map((s) => ({ speaker: s.speaker, text: s.text, offsetMs: Math.max(0, Math.round(s.start * 1000)) }));
  }
  return r.text.trim() ? [{ speaker: null, text: r.text.trim(), offsetMs: 0 }] : [];
}

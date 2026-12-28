/**
 * SUP-4 meetings (ported from public 8d484ac / PR #122) — the incremental
 * pass, the summary and its DELIVERY.
 *
 *   runIncrementalPass   every N new lines (and once more at the end): the
 *                        Utility seat extracts new action items, decisions,
 *                        open questions and a segment note (meeting-extract).
 *   finalizeMeeting      once per meeting (claimed on summaryPostedAt): the
 *                        final pass, the summary composed (meeting-summary),
 *                        stored on the meeting, posted to the agent's HOME
 *                        chat (never a ghost chat) and the meeting chat, and —
 *                        when the agent's setting says so — emailed to the
 *                        owner with Digby's own sender. A meeting that failed
 *                        (before it was admitted, or — production — because
 *                        its announcement could not be posted) gets a one-line
 *                        notice instead.
 *   summaryForMeetingChat  the bounded plain summary the owner may have posted
 *                        into the meeting before leaving (gated as a public post
 *                        by the caller).
 *
 * Action items stay in the summary: the instance has no personal task list
 * (project to-dos belong to the fleet, Asana is a personal connector behind
 * approvals), so the summary invites the owner to turn items into tasks in the
 * home chat, where the normal tools and approval rules apply.
 */

import prisma from '../../../config/database';
import logger from '../../../utils/logger';
import { ownerFirstName } from './meeting-answer';
import { extractIncrementally, mergeItems, type ActionItem, type Decision, type UtilityChatFn } from './meeting-extract';
import { formatFollowThroughMarkdown, stageMeetingFollowThrough, type MeetingFollowThroughDeps } from './meeting-followthrough';
import { MEETING_LIMITS } from './meeting-limits';
import * as ops from './meeting-ops';
import { MEETING_PLATFORM_LABEL, type MeetingPlatform } from './meeting-shared';
import { endReasonSentence } from './meeting-state';
import { composeSummary, formatSummaryMarkdown, formatSummaryPlain, type MeetingSummary } from './meeting-summary';
import { loadLines, tailLines } from './meeting-transcript';

const asArray = <T>(v: unknown): T[] => (Array.isArray(v) ? (v as T[]) : []);

export interface FinalizeDeps {
  utilityChat?: UtilityChatFn;
  followThrough?: MeetingFollowThroughDeps;
}

/** One incremental pass over the lines after extractedThrough. Returns whether it ran. */
export async function runIncrementalPass(meetingId: string, opts: { final?: boolean; deps?: FinalizeDeps } = {}): Promise<boolean> {
  const m = await prisma.meeting.findUnique({
    where: { id: meetingId },
    select: { id: true, transcriptLineCount: true, extractedThrough: true, actionItems: true, decisions: true, segmentNotes: true },
  });
  if (!m) return false;
  const pending = m.transcriptLineCount - m.extractedThrough;
  if (pending <= 0 || (!opts.final && pending < MEETING_LIMITS.extractEveryLines)) return false;
  const lines = await loadLines(meetingId, { afterSeq: m.extractedThrough, limit: 400 });
  if (!lines.length) return false;
  const through = lines[lines.length - 1].seq;
  const existingA = asArray<ActionItem>(m.actionItems);
  const existingD = asArray<Decision>(m.decisions);
  const r = await extractIncrementally({ lines, existingActionItems: existingA, existingDecisions: existingD, utilityChat: opts.deps?.utilityChat });
  const notes = asArray<{ note: string; through: number; openQuestions?: string[] }>(m.segmentNotes);
  // A failed model call still advances the cursor on the FINAL pass (the summary uses the tail);
  // mid-meeting it leaves the lines for the next pass.
  if (!r.ok && !opts.final) return false;
  await prisma.meeting.updateMany({
    where: { id: meetingId, extractedThrough: m.extractedThrough },
    data: {
      extractedThrough: through,
      actionItems: mergeItems(existingA, r.actionItems) as any,
      decisions: mergeItems(existingD, r.decisions) as any,
      ...(r.ok && (r.note || r.openQuestions.length) ? { segmentNotes: [...notes, { note: r.note, through, openQuestions: r.openQuestions }].slice(-200) as any } : {}),
    },
  });
  return true;
}

interface LoadedMeeting {
  id: string; ownerId: string; agentId: string; chatId: string | null; platform: string; title: string; state: string;
  endReason: string | null; error: string | null; participants: unknown; actionItems: unknown; decisions: unknown; segmentNotes: unknown;
  transcriptLineCount: number; joinedAt: Date | null; endedAt: Date | null; createdAt: Date; urlRedacted: string;
}

const MEETING_SELECT = {
  id: true, ownerId: true, agentId: true, chatId: true, platform: true, title: true, state: true, endReason: true, error: true,
  participants: true, actionItems: true, decisions: true, segmentNotes: true, transcriptLineCount: true, joinedAt: true, endedAt: true,
  createdAt: true, urlRedacted: true,
} as const;

function participantNames(v: unknown): string[] {
  return asArray<{ name?: string }>(v).map((p) => String(p?.name ?? '').trim()).filter(Boolean);
}

/** Compose the summary from what the meeting holds now. */
export async function buildSummary(m: LoadedMeeting, deps: FinalizeDeps = {}): Promise<MeetingSummary> {
  const notes = asArray<{ note?: string; openQuestions?: string[] }>(m.segmentNotes);
  const tail = await tailLines(m.id, 300);
  return composeSummary({
    title: m.title,
    platform: m.platform as MeetingPlatform,
    participants: participantNames(m.participants),
    notes: notes.map((n) => String(n?.note ?? '')).filter(Boolean),
    actionItems: asArray<ActionItem>(m.actionItems),
    decisions: asArray<Decision>(m.decisions),
    openQuestions: notes.flatMap((n) => asArray<string>(n?.openQuestions)).slice(-30),
    tail,
    lineCount: m.transcriptLineCount,
  }, { utilityChat: deps.utilityChat, maxChars: MEETING_LIMITS.summaryContextChars });
}

/** The plain summary for posting into the meeting chat before leaving (the caller gates it). */
export async function summaryForMeetingChat(meetingId: string, deps: FinalizeDeps = {}): Promise<string | null> {
  await runIncrementalPass(meetingId, { final: true, deps }).catch(() => false);
  const m = await prisma.meeting.findUnique({ where: { id: meetingId }, select: MEETING_SELECT }) as LoadedMeeting | null;
  if (!m || !m.transcriptLineCount) return null;
  const s = await buildSummary(m, deps);
  return formatSummaryPlain(s, { maxChars: 1400, title: 'Meeting notes' });
}

/**
 * Deliver the after-meeting summary exactly once. Returns what happened:
 *   - 'delivered': summary composed, saved and posted;
 *   - 'notice': failure notice posted for a meeting that never joined;
 *   - 'skipped': already finalized (or claimed by another worker), or ineligible;
 *   - 'failed': composing or posting failed before delivery — `summaryPostedAt`
 *     is released back to null so the cron / next retry can try again.
 * Never throws.
 */
export async function finalizeMeeting(meetingId: string, deps: FinalizeDeps = {}): Promise<'delivered' | 'notice' | 'skipped' | 'failed'> {
  let claimedAt: Date | null = null;
  let deliveredToChat = false;
  try {
    // CLAIM: one finalizer per meeting, whichever pump sees the end first.
    const claimTs = new Date();
    const claimed = await prisma.meeting.updateMany({
      where: { id: meetingId, summaryPostedAt: null, state: { in: ['ended', 'failed'] } },
      data: { summaryPostedAt: claimTs },
    });
    if (claimed.count !== 1) return 'skipped';
    claimedAt = claimTs;
    const first = await prisma.meeting.findUnique({ where: { id: meetingId }, select: MEETING_SELECT }) as LoadedMeeting | null;
    if (!first) return 'skipped';
    const [agent, owner, settings] = await Promise.all([
      prisma.namedAgent.findFirst({ where: { id: first.agentId, ownerId: first.ownerId }, select: { name: true, homeChatId: true, toolGroups: true } }),
      prisma.user.findUnique({ where: { id: first.ownerId }, select: { email: true, firstName: true, name: true, isChild: true } }),
      prisma.namedAgentMeetingSettings.findUnique({ where: { agentId: first.agentId }, select: { emailSummary: true } }),
    ]);
    if (!agent || !owner || owner.isChild) return 'skipped';
    const label = MEETING_PLATFORM_LABEL[first.platform as MeetingPlatform] ?? 'meeting';
    const what = first.title ? `"${first.title}"` : `the ${label} meeting`;

    if (first.state === 'failed' || !first.joinedAt) {
      const line = `I couldn't take notes in ${what}: ${endReasonSentence(first.endReason)}`;
      if (first.chatId) {
        await ops.postChatNote({ ownerId: first.ownerId, chatId: first.chatId, meetingId, kind: 'meeting_notice', content: line });
        deliveredToChat = true;
      }
      if (agent.homeChatId) {
        await ops.postChatNote({ ownerId: first.ownerId, chatId: agent.homeChatId, meetingId, kind: 'meeting_notice', content: line });
        deliveredToChat = true;
      }
      return 'notice';
    }

    await runIncrementalPass(meetingId, { final: true, deps }).catch(() => false);
    const m = await prisma.meeting.findUnique({ where: { id: meetingId }, select: MEETING_SELECT }) as LoadedMeeting;
    const summary = await buildSummary(m, deps);
    const markdown = formatSummaryMarkdown(summary, {
      title: m.title,
      platform: m.platform as MeetingPlatform,
      startedAt: m.joinedAt,
      endedAt: m.endedAt,
      participants: participantNames(m.participants),
      endSentence: endReasonSentence(m.endReason),
      lineCount: m.transcriptLineCount,
      agentName: agent.name,
    });
    await prisma.meeting.updateMany({
      where: { id: meetingId },
      data: {
        summary: markdown,
        actionItems: summary.actionItems as any,
        decisions: summary.decisions.map((text) => ({ text })) as any,
      },
    });
    let followThroughSection = '';
    if (summary.actionItems.length || summary.decisions.length) {
      try {
        const ft = await stageMeetingFollowThrough(
          {
            meeting: {
              id: m.id,
              ownerId: m.ownerId,
              agentId: m.agentId,
              chatId: m.chatId,
              platform: m.platform as MeetingPlatform,
              title: m.title,
              participants: m.participants,
              joinedAt: m.joinedAt,
              endedAt: m.endedAt,
            },
            agent: {
              name: agent.name,
              homeChatId: agent.homeChatId,
              toolGroups: agent.toolGroups,
            },
            owner: {
              email: owner.email,
              firstName: owner.firstName,
              name: owner.name,
            },
            summary,
            rawActionItems: asArray<ActionItem>(m.actionItems),
          },
          deps.followThrough,
        );
        followThroughSection = formatFollowThroughMarkdown(ft, { agentName: agent.name });
      } catch (err: any) {
        logger.warn(`meetings: follow-through staging for meeting ${meetingId.slice(0, 8)} failed: ${err?.message ?? err}`);
      }
    }
    const homeMarkdown = followThroughSection ? `${markdown}\n\n${followThroughSection}` : markdown;
    if (m.chatId) {
      await ops.postChatNote({
        ownerId: m.ownerId,
        chatId: m.chatId,
        meetingId,
        kind: 'meeting_summary',
        content: m.chatId === agent.homeChatId ? homeMarkdown : markdown,
      });
      deliveredToChat = true;
    }
    if (agent.homeChatId && agent.homeChatId !== m.chatId) {
      await ops.postChatNote({ ownerId: m.ownerId, chatId: agent.homeChatId, meetingId, kind: 'meeting_summary', content: homeMarkdown });
      deliveredToChat = true;
    }
    if (settings?.emailSummary && owner.email) {
      const r = await ops.emailOwner({
        to: owner.email,
        subject: `Meeting notes: ${(m.title || `${label} meeting`).slice(0, 150)}`,
        text: `Hi ${ownerFirstName(owner) || 'there'},\n\n${agent.name} took notes in ${what}.\n\n${formatSummaryPlain(summary)}\n\n${endReasonSentence(m.endReason)} The full transcript is on ${agent.name}'s Meetings tab in Digby.`,
        chatId: m.chatId ?? undefined,
      });
      if (!r.ok) logger.warn(`meetings: summary email for meeting ${meetingId.slice(0, 8)} not sent (${(r.error ?? '').slice(0, 120)})`);
    }
    return 'delivered';
  } catch (err: any) {
    if (claimedAt && !deliveredToChat) {
      await prisma.meeting.updateMany({
        where: { id: meetingId, summaryPostedAt: claimedAt },
        data: { summaryPostedAt: null },
      }).catch(() => undefined);
    }
    logger.warn(`meetings: finalize ${meetingId.slice(0, 8)} failed: ${err?.message ?? err}`);
    return 'failed';
  }
}

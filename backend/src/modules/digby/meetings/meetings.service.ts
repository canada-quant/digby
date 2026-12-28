/**
 * SUP-4 meetings — persistence, the start / leave lifecycle and the per-agent
 * meeting settings.
 *
 * TENANCY. OWNER-ONLY, the SUP-2 rule: every read and write is scoped by
 * `ownerId` INSIDE the query, so a meeting or agent the caller does not own is
 * a 404 exactly like a missing id. Digby Kids accounts are refused on every
 * route (rejectChild) and again here; an agent never joins for a kid account.
 *
 * CONSENT. An agent joins only when its owner said so: "send to a meeting
 * now" (a link the owner typed) or the per-agent calendar opt-in
 * (meeting-calendar.ts). It announces itself in the meeting chat on join —
 * "taking notes for <owner>; say 'Digby leave' to remove me" — unless an
 * admin turned the announcement off (system setting, default ON), and leaves
 * at once when anyone types or says "Digby leave". Meeting chats are never
 * ghost chats.
 *
 * LOGGING. The join link is stored (the browser service needs it) and never
 * logged: log lines and every list carry `urlRedacted`.
 */

import prisma from '../../../config/database';
import { AppError } from '../../../middleware/app-error';
import logger from '../../../utils/logger';
import { isAdminViewer } from '../view/view-mode';
import { ownerFirstName } from './meeting-answer';
import { finishLocalMeeting } from './local-meeting.service';
import { meetingClient, type MeetingClient } from './meeting-client';
import { summaryForMeetingChat } from './meeting-finalize';
import {
  LIVE_MEETING_STATES, MEETINGS_ANNOUNCE_SETTING, MEETING_LIMITS, audioFallbackAllowed, isLiveMeetingState, meetingsAvailability,
} from './meeting-limits';
import * as ops from './meeting-ops';
import { startPumpInBackground, WAKE_WORDS } from './meeting-pump';
import { MEETING_PLATFORMS, MEETING_PLATFORM_LABEL, botDisplayName, parseMeetingUrl, type MeetingPlatform } from './meeting-shared';
import { endReasonSentence, isTerminal } from './meeting-state';
import { loadLines } from './meeting-transcript';

export interface MeetingViewer {
  id: string;
  role?: string | null;
  email?: string | null;
  isChild?: boolean;
}

interface Scope {
  userId: string;
  admin: boolean;
}

const notFound = () => new AppError(404, 'Meeting not found');
const agentNotFound = () => new AppError(404, 'Agent not found');
const childRefused = () => new AppError(403, 'This feature is not available on a child account.');

async function scopeFor(viewer: MeetingViewer): Promise<Scope> {
  if (viewer.isChild) throw childRefused();
  const row = await prisma.user.findUnique({ where: { id: viewer.id }, select: { id: true, role: true, email: true, isChild: true, isActive: true, deletedAt: true } });
  if (!row || row.isActive === false || row.deletedAt) throw new AppError(401, 'Not signed in');
  if (row.isChild) throw childRefused();
  return { userId: row.id, admin: isAdminViewer(row as any) };
}

type AgentRow = { id: string; ownerId: string; name: string; emoji: string | null; status: string; homeChatId: string | null };

async function ownedAgent(ownerId: string, agentId: string): Promise<AgentRow> {
  const row = await prisma.namedAgent.findFirst({
    where: { id: agentId, ownerId, archivedAt: null },
    select: { id: true, ownerId: true, name: true, emoji: true, status: true, homeChatId: true },
  }) as AgentRow | null;
  if (!row) throw agentNotFound();
  return row;
}

// ── Settings ─────────────────────────────────────────────────────────────────

export interface MeetingSettingsDto {
  autoJoin: boolean;
  leadMinutes: number;
  onlyIfOrganizer: boolean;
  onlyWithExternal: boolean;
  keyword: string;
  answerQuestions: boolean;
  postSummaryInMeeting: boolean;
  emailSummary: boolean;
  allowConnectors: boolean;
  allowOwnerMemory: boolean;
  audioFallback: boolean;
}

export const DEFAULT_MEETING_SETTINGS: MeetingSettingsDto = Object.freeze({
  autoJoin: false,
  leadMinutes: 1,
  onlyIfOrganizer: false,
  onlyWithExternal: false,
  keyword: '',
  answerQuestions: true,
  postSummaryInMeeting: false,
  emailSummary: false,
  allowConnectors: false,
  allowOwnerMemory: false,
  audioFallback: false,
});

const SETTINGS_SELECT = {
  autoJoin: true, leadMinutes: true, onlyIfOrganizer: true, onlyWithExternal: true, keyword: true, answerQuestions: true,
  postSummaryInMeeting: true, emailSummary: true, allowConnectors: true, allowOwnerMemory: true, audioFallback: true,
} as const;

async function loadSettings(agentId: string): Promise<MeetingSettingsDto> {
  const row = await prisma.namedAgentMeetingSettings.findUnique({ where: { agentId }, select: SETTINGS_SELECT }) as MeetingSettingsDto | null;
  return row ? { ...DEFAULT_MEETING_SETTINGS, ...row } : { ...DEFAULT_MEETING_SETTINGS };
}

export async function getMeetingSettings(viewer: MeetingViewer, agentId: string): Promise<MeetingSettingsDto> {
  const scope = await scopeFor(viewer);
  await ownedAgent(scope.userId, agentId);
  return loadSettings(agentId);
}

export async function updateMeetingSettings(viewer: MeetingViewer, agentId: string, patch: Partial<MeetingSettingsDto>): Promise<MeetingSettingsDto> {
  const scope = await scopeFor(viewer);
  await ownedAgent(scope.userId, agentId);
  if (patch.audioFallback === true && !audioFallbackAllowed()) {
    throw new AppError(400, 'The audio fallback is not enabled on this Digby. An admin can turn it on with MEETINGS_AUDIO_FALLBACK_ENABLED.');
  }
  const data: Record<string, unknown> = {};
  for (const k of Object.keys(DEFAULT_MEETING_SETTINGS) as Array<keyof MeetingSettingsDto>) {
    if (patch[k] !== undefined) data[k] = patch[k];
  }
  if (Object.keys(data).length) {
    await prisma.namedAgentMeetingSettings.upsert({
      where: { agentId },
      create: { agentId, ownerId: scope.userId, ...DEFAULT_MEETING_SETTINGS, ...data },
      update: data,
    });
    await ops.auditMeeting(scope.userId, 'agent.meeting_settings', { agentId, fields: Object.keys(data) });
  }
  return loadSettings(agentId);
}

// ── Admin: announce on join ──────────────────────────────────────────────────

export async function announceOnJoinEnabled(): Promise<boolean> {
  const row = await prisma.systemSetting.findUnique({ where: { key: MEETINGS_ANNOUNCE_SETTING } }).catch(() => null);
  return !row || row.value !== 'off';
}

export async function setMeetingsAdmin(viewer: MeetingViewer, input: { announceOnJoin: boolean }): Promise<{ announceOnJoin: boolean }> {
  const scope = await scopeFor(viewer);
  if (!scope.admin) throw new AppError(403, 'Only an admin can change this.');
  const value = input.announceOnJoin ? 'on' : 'off';
  await prisma.systemSetting.upsert({ where: { key: MEETINGS_ANNOUNCE_SETTING }, create: { key: MEETINGS_ANNOUNCE_SETTING, value }, update: { value } });
  logger.info(`meetings: admin ${scope.userId} set announce-on-join ${value}`);
  return { announceOnJoin: input.announceOnJoin };
}

export async function meetingsMeta(viewer: MeetingViewer) {
  const scope = await scopeFor(viewer);
  const availability = meetingsAvailability();
  const { isSovereignProfile } = await import('../../../config/model-profile');
  return {
    available: availability.available,
    unavailableReason: availability.reason,
    platforms: MEETING_PLATFORMS.map((id) => ({ id, label: MEETING_PLATFORM_LABEL[id] })),
    announceOnJoin: await announceOnJoinEnabled(),
    audioFallbackAvailable: audioFallbackAllowed(),
    sovereign: isSovereignProfile(),
    isAdmin: scope.admin,
    limits: {
      leadMinutesMin: MEETING_LIMITS.leadMinutesMin,
      leadMinutesMax: MEETING_LIMITS.leadMinutesMax,
      keywordMax: MEETING_LIMITS.keywordMax,
      titleMax: MEETING_LIMITS.titleMax,
      urlMax: MEETING_LIMITS.urlMax,
      lobbyTimeoutMinutes: Math.round(MEETING_LIMITS.lobbyTimeoutMs / 60_000),
    },
  };
}

// ── DTOs ─────────────────────────────────────────────────────────────────────

const MEETING_SELECT = {
  id: true, ownerId: true, agentId: true, chatId: true, platform: true, urlRedacted: true, title: true, source: true,
  scheduledStart: true, state: true, endReason: true, error: true, participants: true, actionItems: true, decisions: true,
  segmentNotes: true, summary: true, summaryPostedAt: true, transcriptLineCount: true, captionsSource: true, answersCount: true,
  joinedAt: true, endedAt: true, createdAt: true, updatedAt: true,
} as const;

type MeetingRow = {
  id: string; ownerId: string; agentId: string; chatId: string | null; platform: string; urlRedacted: string; title: string; source: string;
  scheduledStart: Date | null; state: string; endReason: string | null; error: string | null; participants: unknown; actionItems: unknown;
  decisions: unknown; segmentNotes: unknown; summary: string | null; summaryPostedAt: Date | null; transcriptLineCount: number;
  captionsSource: string; answersCount: number; joinedAt: Date | null; endedAt: Date | null; createdAt: Date; updatedAt: Date;
};

const arr = <T>(v: unknown): T[] => (Array.isArray(v) ? (v as T[]) : []);

function toSummaryDto(r: MeetingRow) {
  return {
    id: r.id,
    agentId: r.agentId,
    chatId: r.chatId,
    platform: r.platform as MeetingPlatform,
    platformLabel: MEETING_PLATFORM_LABEL[r.platform as MeetingPlatform] ?? r.platform,
    title: r.title,
    urlRedacted: r.urlRedacted,
    source: r.source as 'manual' | 'calendar',
    scheduledStart: r.scheduledStart,
    state: r.state,
    live: isLiveMeetingState(r.state),
    endReason: r.endReason,
    endSentence: isTerminal(r.state) ? endReasonSentence(r.endReason) : null,
    error: r.error,
    participantCount: arr(r.participants).length,
    actionItemCount: arr(r.actionItems).length,
    transcriptLineCount: r.transcriptLineCount,
    hasSummary: !!r.summary,
    captionsSource: r.captionsSource,
    joinedAt: r.joinedAt,
    endedAt: r.endedAt,
    createdAt: r.createdAt,
  };
}

function toDetailDto(r: MeetingRow) {
  const notes = arr<{ note?: string; openQuestions?: string[] }>(r.segmentNotes);
  return {
    ...toSummaryDto(r),
    participants: arr<{ name: string; firstSeenAt: string }>(r.participants),
    actionItems: arr<{ text: string; owner: string | null }>(r.actionItems).map((a) => ({ text: String(a?.text ?? ''), owner: a?.owner ?? null })),
    decisions: arr<{ text: string }>(r.decisions).map((d) => String(d?.text ?? '')).filter(Boolean),
    openQuestions: [...new Set(notes.flatMap((n) => arr<string>(n?.openQuestions)))].slice(-30),
    summary: r.summary,
    summaryPostedAt: r.summaryPostedAt,
    answersCount: r.answersCount,
  };
}

// ── Start ────────────────────────────────────────────────────────────────────

export interface StartInput {
  ownerId: string;
  agentId: string;
  url: string;
  title?: string;
  source: 'manual' | 'calendar';
  calendarEventKey?: string | null;
  scheduledStart?: Date | null;
}

export interface StartDeps {
  client?: MeetingClient;
  /** Tests: do not start the background pump. */
  noPump?: boolean;
}

/**
 * Start a meeting for an owner's agent (the API's "send now" and the calendar
 * auto-join). The caller has already established who the owner is.
 */
export async function startMeetingInternal(input: StartInput, deps: StartDeps = {}) {
  const availability = meetingsAvailability();
  if (!availability.available) throw new AppError(503, availability.reason ?? 'Meetings are not available on this Digby.');
  const parsed = parseMeetingUrl(input.url);
  if (!parsed) throw new AppError(400, 'That is not a Google Meet, Zoom or Microsoft Teams join link.');
  const owner = await prisma.user.findUnique({ where: { id: input.ownerId }, select: { id: true, isChild: true, isActive: true, deletedAt: true, firstName: true, name: true } });
  if (!owner || owner.isActive === false || owner.deletedAt) throw new AppError(401, 'Not signed in');
  if (owner.isChild) throw childRefused();
  const agent = await ownedAgent(input.ownerId, input.agentId);
  if (agent.status !== 'active') throw new AppError(409, `${agent.name} is ${agent.status}. Resume it to send it to a meeting.`);

  const live = await prisma.meeting.findMany({
    where: { ownerId: input.ownerId, state: { in: [...LIVE_MEETING_STATES] } },
    select: { id: true, agentId: true, url: true },
    take: 20,
  }) as Array<{ id: string; agentId: string; url: string }>;
  if (live.some((x) => x.agentId === agent.id)) throw new AppError(409, `${agent.name} is already in a meeting. Make it leave that one first.`);
  if (input.source === 'calendar' && live.some((x) => x.url === parsed.url)) throw new AppError(409, 'Another of your agents is already in this meeting.');
  if (live.length >= MEETING_LIMITS.liveMeetingsPerOwner) throw new AppError(409, `Your agents can be in up to ${MEETING_LIMITS.liveMeetingsPerOwner} meetings at once.`);

  const settings = await loadSettings(agent.id);
  const title = String(input.title ?? '').replace(/\s+/g, ' ').trim().slice(0, MEETING_LIMITS.titleMax);
  let meeting: MeetingRow;
  try {
    meeting = await prisma.meeting.create({
      data: {
        ownerId: input.ownerId,
        agentId: agent.id,
        platform: parsed.platform,
        url: parsed.url,
        urlRedacted: parsed.redacted,
        title,
        source: input.source,
        calendarEventKey: input.calendarEventKey ?? null,
        scheduledStart: input.scheduledStart ?? null,
        state: 'joining',
        captionsSource: 'captions',
      },
      select: MEETING_SELECT,
    }) as MeetingRow;
  } catch (err: any) {
    if (err?.code === 'P2002') throw new AppError(409, `${agent.name} already joined this calendar event.`);
    throw err;
  }

  const fail = async (reason: string, message: string) => {
    await prisma.meeting.updateMany({
      where: { id: meeting.id },
      data: { state: 'failed', endReason: reason, error: message.slice(0, 300), endedAt: new Date(), ...(input.source === 'manual' ? { summaryPostedAt: new Date() } : {}) },
    });
  };

  // The meeting chat: owned by the agent, so the SUP-2 runtime applies to it.
  let chatId: string;
  try {
    chatId = await ops.createMeetingChat(input.ownerId, agent, ops.meetingChatTitle(agent, title, MEETING_PLATFORM_LABEL[parsed.platform]));
    await prisma.meeting.updateMany({ where: { id: meeting.id }, data: { chatId } });
  } catch (err: any) {
    await fail('error', 'could not create the meeting chat');
    logger.warn(`meetings: chat for meeting ${meeting.id.slice(0, 8)} not created: ${err?.message ?? err}`);
    throw new AppError(500, 'Could not set up the meeting. Try again.');
  }

  const first = ownerFirstName(owner);
  const announce = (await announceOnJoinEnabled())
    ? `Hi, I'm Digby, taking notes for ${first || 'my owner'}. Say or type "Digby leave" to remove me.`
    : null;
  const client = deps.client ?? meetingClient();
  const started = await client.start(meeting.id, {
    platform: parsed.platform,
    url: parsed.url,
    botName: botDisplayName(first),
    announce,
    wakeWords: WAKE_WORDS,
    lobbyTimeoutMs: MEETING_LIMITS.lobbyTimeoutMs,
    aloneTimeoutMs: MEETING_LIMITS.aloneTimeoutMs,
    emptyTimeoutMs: MEETING_LIMITS.emptyTimeoutMs,
    maxDurationMs: MEETING_LIMITS.maxDurationMs,
    captions: true,
    audioFallback: settings.audioFallback && audioFallbackAllowed(),
  });
  if (!started.ok) {
    await fail('error', `the browser service could not start the meeting (${started.error})`);
    logger.warn(`meetings: start of ${parsed.redacted} for agent ${agent.id.slice(0, 8)} failed (${started.status ?? '-'}: ${started.error})`);
    throw new AppError(started.status === 503 ? 503 : 502, started.status === 503
      ? 'The hosted browser is busy with other meetings right now. Try again in a few minutes.'
      : 'The hosted browser could not open the meeting. Try again.');
  }
  logger.info(`meetings: agent ${agent.id.slice(0, 8)} joining ${parsed.redacted} (${input.source})`);
  await ops.auditMeeting(input.ownerId, 'agent.meeting_started', { agentId: agent.id, meetingId: meeting.id, platform: parsed.platform, source: input.source });
  if (!deps.noPump) startPumpInBackground(meeting.id);
  const fresh = await prisma.meeting.findUnique({ where: { id: meeting.id }, select: MEETING_SELECT }) as MeetingRow;
  return toDetailDto(fresh);
}

/** POST /named-agents/:id/meetings — send the agent to a meeting now. */
export async function startMeeting(viewer: MeetingViewer, agentId: string, input: { url: string; title?: string }, deps: StartDeps = {}) {
  const scope = await scopeFor(viewer);
  return startMeetingInternal({ ownerId: scope.userId, agentId, url: input.url, title: input.title, source: 'manual' }, deps);
}

// ── Reads ────────────────────────────────────────────────────────────────────

export async function listMeetings(viewer: MeetingViewer, agentId: string, opts: { before?: string | null; limit?: number } = {}) {
  const scope = await scopeFor(viewer);
  await ownedAgent(scope.userId, agentId);
  const limit = Math.min(Math.max(1, opts.limit ?? 20), MEETING_LIMITS.listPage);
  const before = opts.before ? new Date(opts.before) : null;
  const rows = await prisma.meeting.findMany({
    where: { ownerId: scope.userId, agentId, ...(before && !Number.isNaN(before.getTime()) ? { createdAt: { lt: before } } : {}) },
    orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
    take: limit + 1,
    select: MEETING_SELECT,
  }) as MeetingRow[];
  const page = rows.slice(0, limit);
  return {
    meetings: page.map(toSummaryDto),
    nextBefore: rows.length > limit ? page[page.length - 1].createdAt.toISOString() : null,
  };
}

export async function getMeeting(viewer: MeetingViewer, meetingId: string, opts: { after?: number } = {}) {
  const scope = await scopeFor(viewer);
  const row = await prisma.meeting.findFirst({ where: { id: meetingId, ownerId: scope.userId }, select: MEETING_SELECT }) as MeetingRow | null;
  if (!row) throw notFound();
  const after = Math.max(0, Math.floor(opts.after ?? 0));
  const lines = await loadLines(row.id, { afterSeq: after, limit: MEETING_LIMITS.transcriptPage + 1 });
  const page = lines.slice(0, MEETING_LIMITS.transcriptPage);
  return {
    ...toDetailDto(row),
    transcript: {
      lines: page.map((l) => ({ seq: l.seq, speaker: l.speaker, text: l.text, source: l.source, spokenAt: l.spokenAt })),
      after,
      nextAfter: page.length ? page[page.length - 1].seq : after,
      hasMore: lines.length > MEETING_LIMITS.transcriptPage,
    },
  };
}

// ── Leave ────────────────────────────────────────────────────────────────────

/** POST /meetings/:id/leave — the owner tells the agent to leave (optionally posting the summary first). */
export async function leaveMeeting(viewer: MeetingViewer, meetingId: string, input: { postSummary?: boolean } = {}, deps: StartDeps = {}) {
  const scope = await scopeFor(viewer);
  const row = await prisma.meeting.findFirst({ where: { id: meetingId, ownerId: scope.userId }, select: MEETING_SELECT }) as MeetingRow | null;
  if (!row) throw notFound();
  if (!isLiveMeetingState(row.state) || row.state === 'leaving') return toDetailDto(row);
  if (row.platform === 'local') {
    await finishLocalMeeting(viewer, row.id);
    const freshLocal = await prisma.meeting.findUnique({ where: { id: row.id }, select: MEETING_SELECT }) as MeetingRow;
    return toDetailDto(freshLocal);
  }
  const settings = await loadSettings(row.agentId);
  let message: string | null = null;
  if (row.state === 'joined' && (input.postSummary ?? settings.postSummaryInMeeting) && row.chatId) {
    const text = await summaryForMeetingChat(row.id).catch(() => null);
    if (text) {
      const gate = await ops.publicPostAllowed({ ownerId: scope.userId, chatId: row.chatId, meetingLabel: row.urlRedacted, text });
      if (gate.allowed) message = text;
      else {
        await ops.postChatNote({ ownerId: scope.userId, chatId: row.chatId, meetingId: row.id, kind: 'meeting_notice', content: `I did not post the summary in the meeting chat (${gate.why ?? 'held for review'}).` });
      }
    }
  }
  const client = deps.client ?? meetingClient();
  const r = await client.leave(row.id, { message });
  if (!r.ok && r.status === 404) {
    // The browser service no longer has it: the meeting is over as far as anyone can tell.
    await prisma.meeting.updateMany({
      where: { id: row.id, state: row.state },
      data: { state: row.joinedAt ? 'ended' : 'failed', endReason: 'owner_left', endedAt: new Date(), pumpLeaseUntil: null },
    });
  } else if (!r.ok) {
    throw new AppError(502, 'Could not reach the hosted browser to leave the meeting. Try again.');
  } else {
    await prisma.meeting.updateMany({ where: { id: row.id, state: row.state }, data: { state: row.state === 'joined' ? 'leaving' : row.state } });
  }
  await ops.auditMeeting(scope.userId, 'agent.meeting_leave_requested', { agentId: row.agentId, meetingId: row.id });
  if (!deps.noPump) startPumpInBackground(row.id);
  const fresh = await prisma.meeting.findUnique({ where: { id: row.id }, select: MEETING_SELECT }) as MeetingRow;
  return toDetailDto(fresh);
}

// ── Upcoming auto-joins ──────────────────────────────────────────────────────

export async function upcomingMeetings(viewer: MeetingViewer, agentId: string) {
  const scope = await scopeFor(viewer);
  await ownedAgent(scope.userId, agentId);
  const settings = await loadSettings(agentId);
  const { upcomingAutoJoins } = await import('./meeting-calendar');
  return { autoJoin: settings.autoJoin, ...(await upcomingAutoJoins(scope.userId, settings)) };
}

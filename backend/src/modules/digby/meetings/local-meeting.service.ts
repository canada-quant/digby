/**
 * Phase 3C (G16) — Bot-Free Local Meeting Capture Service.
 *
 * Captures meetings locally from `Digby.app` (ScreenCaptureKit system audio +
 * microphone via on-device `transcribe.cpp`) with ZERO guest browser bot.
 * Reuses the existing `Meeting` and `MeetingTranscriptLine` models cleanly
 * (`platform: 'local'`, `state: 'in_meeting'`, `captionsSource: 'audio'`),
 * runs incremental action-item extraction via `runIncrementalPass`, surfaces
 * read-only **Commitment Whispers** from `NamedAgentFinding` (`kind: 'open_loop'`,
 * `status: 'open'`), and triggers Phase 1D's full `finalizeMeeting` pipeline
 * (summary + idempotent `NamedAgentFinding` commitments + bounded draft-only
 * follow-up email) on finish.
 *
 * TENANCY. Strictly owner-scoped (`ownerId: scope.userId`) on every query;
 * another user's meeting, agent, or chat always returns 404. Child accounts
 * (Digby Kids) are refused at both route (`rejectChild`) and service layers.
 */

import prisma from '../../../config/database';
import { AppError } from '../../../middleware/app-error';
import logger from '../../../utils/logger';
import { NAMED_AGENTS_DISABLED_MESSAGE, namedAgentsDisabled } from '../named-agents/named-agent-limits';
import { finalizeMeeting, runIncrementalPass, type FinalizeDeps } from './meeting-finalize';
import { LIVE_MEETING_STATES, MEETING_LIMITS, meetingsDisabled } from './meeting-limits';
import * as ops from './meeting-ops';
import { MEETING_PLATFORM_LABEL, UNKNOWN_SPEAKER, normalizeSpeaker } from './meeting-shared';
import {
  appendTranscriptLines,
  checkpointNote,
  loadLines,
  sanitizeTranscriptText,
  type MeetingParticipantRecord,
} from './meeting-transcript';
import type { MeetingViewer } from './meetings.service';

export interface CommitmentWhisper {
  id: string;
  title: string;
  dueAt: Date | null;
}

export type LocalParticipantInput = string | { name: string; email?: string };

export interface StartLocalMeetingInput {
  title?: string;
  chatId?: string;
  agentId?: string;
  participants?: readonly LocalParticipantInput[];
}

export interface LocalTranscriptLineInput {
  speaker?: string | null;
  text: string;
  spokenAt?: string | number | Date | null;
}

export interface AppendLocalLinesInput {
  lines: readonly LocalTranscriptLineInput[];
}

export interface LocalMeetingDeps {
  finalizeDeps?: FinalizeDeps;
  now?: () => Date;
  /**
   * When true, await incremental LLM extraction / finalization inline instead
   * of scheduling them in the background. HTTP routes leave this false so
   * `/lines` and `/finish` never block request threads on LLM calls.
   */
  awaitBackground?: boolean;
}

const incrementalInFlight = new Map<string, Promise<boolean>>();
const finalizeInFlight = new Map<string, Promise<'delivered' | 'notice' | 'skipped' | 'failed'>>();

/** Wait for any background incremental pass or finalization for a meeting (tests / shutdown). */
export async function waitForLocalMeetingBackground(meetingId: string): Promise<void> {
  const inc = incrementalInFlight.get(meetingId);
  if (inc) await inc.catch(() => false);
  const fin = finalizeInFlight.get(meetingId);
  if (fin) await fin.catch(() => 'failed');
}

function scheduleIncrementalPass(meetingId: string, deps?: FinalizeDeps): boolean {
  if (incrementalInFlight.has(meetingId)) return false;
  const p = runIncrementalPass(meetingId, { deps })
    .catch(() => false)
    .finally(() => {
      if (incrementalInFlight.get(meetingId) === p) incrementalInFlight.delete(meetingId);
    });
  incrementalInFlight.set(meetingId, p);
  return true;
}

function scheduleFinalizeMeeting(meetingId: string, deps?: FinalizeDeps): boolean {
  if (finalizeInFlight.has(meetingId)) return false;
  const p = finalizeMeeting(meetingId, deps)
    .catch(() => 'failed' as const)
    .finally(() => {
      if (finalizeInFlight.get(meetingId) === p) finalizeInFlight.delete(meetingId);
    });
  finalizeInFlight.set(meetingId, p);
  return true;
}

const EMAIL_RE = /^[^\s@<>(),;:"]+@[^\s@<>(),;:"]+\.[^\s@<>(),;:"]+$/;

const WHISPER_STOP_WORDS = new Set([
  'the', 'and', 'for', 'with', 'from', 'that', 'this', 'about', 'into', 'over',
  'meeting', 'meetings', 'sync', 'call', 'calls', 'chat', 'notes', 'local', 'audio',
  'weekly', 'daily', 'monthly', 'biweekly', 'standup', 'checkin', 'check', 'review',
  'update', 'updates', 'team', 'session', 'discussion', 'catchup', 'follow', 'followup',
  'general', 'quick', 'intro', 'planning', 'project', 'status', 'internal', 'external',
]);

const childRefused = () => new AppError(403, 'This feature is not available on a child account.');
const meetingNotFound = () => new AppError(404, 'Meeting not found');
const agentNotFound = () => new AppError(404, 'Agent not found');
const chatNotFound = () => new AppError(404, 'Chat not found');

async function scopeFor(viewer: MeetingViewer): Promise<{ userId: string }> {
  if (viewer.isChild) throw childRefused();
  const row = await prisma.user.findUnique({
    where: { id: viewer.id },
    select: { id: true, isChild: true, isActive: true, deletedAt: true },
  });
  if (!row || row.isActive === false || row.deletedAt) throw new AppError(401, 'Not signed in');
  if (row.isChild) throw childRefused();
  return { userId: row.id };
}

type AgentRow = {
  id: string;
  ownerId: string;
  name: string;
  emoji: string | null;
  status: string;
  homeChatId: string | null;
};

async function resolveAgentAndChat(
  ownerId: string,
  input: { agentId?: string; chatId?: string; title: string },
): Promise<{ agent: AgentRow; chatId: string | null }> {
  let explicitChat: { id: string; ghostMode: boolean; namedAgentId: string | null } | null = null;
  if (input.chatId) {
    const c = await prisma.crossModelChat.findFirst({
      where: { id: input.chatId, userId: ownerId, archivedAt: null },
      select: { id: true, ghostMode: true, namedAgentId: true },
    });
    if (!c) throw chatNotFound();
    if (c.ghostMode) throw new AppError(409, 'Local meeting notes cannot be recorded into a ghost chat.');
    explicitChat = c;
  }

  let agent: AgentRow | null = null;
  if (input.agentId) {
    agent = (await prisma.namedAgent.findFirst({
      where: { id: input.agentId, ownerId, archivedAt: null },
      select: { id: true, ownerId: true, name: true, emoji: true, status: true, homeChatId: true },
    })) as AgentRow | null;
    if (!agent) throw agentNotFound();
    if (agent.status !== 'active') {
      throw new AppError(409, `${agent.name} is ${agent.status}. Resume it to start a local meeting.`);
    }
  } else {
    // 1. Prefer the agent that already owns the target chat (if active).
    if (explicitChat?.namedAgentId) {
      agent = (await prisma.namedAgent.findFirst({
        where: { id: explicitChat.namedAgentId, ownerId, archivedAt: null, status: 'active' },
        select: { id: true, ownerId: true, name: true, emoji: true, status: true, homeChatId: true },
      })) as AgentRow | null;
    }
    // 2. Otherwise pick the owner's first active agent.
    if (!agent) {
      agent = (await prisma.namedAgent.findFirst({
        where: { ownerId, archivedAt: null, status: 'active' },
        orderBy: { createdAt: 'asc' },
        select: { id: true, ownerId: true, name: true, emoji: true, status: true, homeChatId: true },
      })) as AgentRow | null;
    }
    // 3. If the owner has no active agent yet, create a lightweight Meeting Notes agent.
    if (!agent) {
      agent = (await prisma.namedAgent.create({
        data: {
          ownerId,
          name: 'Meeting Notes',
          emoji: '🎙️',
          status: 'active',
        },
        select: { id: true, ownerId: true, name: true, emoji: true, status: true, homeChatId: true },
      })) as AgentRow;
    }
  }

  let chatId: string | null = explicitChat?.id ?? null;
  if (!chatId) {
    try {
      chatId = await ops.createMeetingChat(
        ownerId,
        agent,
        ops.meetingChatTitle(agent, input.title, MEETING_PLATFORM_LABEL.local),
      );
    } catch (err: any) {
      logger.warn(`meetings: local meeting chat creation failed for agent ${agent.id.slice(0, 8)}: ${err?.message ?? err}`);
      chatId = agent.homeChatId ?? null;
    }
  }

  return { agent, chatId };
}

/** Normalize initial participant inputs (strings or `{ name, email? }`) cleanly. Pure. */
export function normalizeLocalParticipants(
  raw: readonly LocalParticipantInput[] | undefined,
  now: Date,
): MeetingParticipantRecord[] {
  if (!Array.isArray(raw) || !raw.length) return [];
  const out: MeetingParticipantRecord[] = [];
  const seen = new Set<string>();
  const atIso = now.toISOString();

  for (const entry of raw.slice(0, MEETING_LIMITS.localParticipantsMax)) {
    let nameRaw = '';
    let emailRaw = '';
    if (typeof entry === 'string') {
      const cleaned = sanitizeTranscriptText(entry, 160);
      if (!cleaned) continue;
      if (EMAIL_RE.test(cleaned.toLowerCase())) {
        emailRaw = cleaned.toLowerCase();
        nameRaw = cleaned.split('@')[0].replace(/[._-]+/g, ' ').trim() || cleaned;
      } else {
        nameRaw = cleaned;
      }
    } else if (entry && typeof entry === 'object') {
      nameRaw = sanitizeTranscriptText(entry.name, 120);
      const e = sanitizeTranscriptText(entry.email ?? '', 254).toLowerCase();
      if (e && EMAIL_RE.test(e)) emailRaw = e;
    }
    const name = normalizeSpeaker(nameRaw);
    if (!name || name === UNKNOWN_SPEAKER) continue;
    const dedupeKey = emailRaw ? `email:${emailRaw}` : `name:${name.toLowerCase()}`;
    if (seen.has(dedupeKey)) continue;
    seen.add(dedupeKey);
    out.push({
      name,
      ...(emailRaw ? { email: emailRaw } : {}),
      firstSeenAt: atIso,
    });
  }
  return out;
}

function escapeRe(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/** Fold Latin diacritics (e.g. "Josée" → "josee") so fr-CA names match consistently. */
function foldDiacritics(text: string): string {
  return String(text ?? '')
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase();
}

function tokenizeSignalText(text: string): string[] {
  return foldDiacritics(text)
    .split(/[^a-z0-9]+/i)
    .map((t) => t.trim())
    .filter((t) => t.length >= 3 && !WHISPER_STOP_WORDS.has(t));
}

function hasWholeToken(haystack: string, token: string): boolean {
  if (!token) return false;
  return new RegExp(`(?:^|[^a-z0-9])${escapeRe(token)}(?:$|[^a-z0-9])`, 'i').test(haystack);
}

/**
 * Pure matcher scoring active open-loop findings against a meeting's
 * participants and title for private **Commitment Whispers**.
 */
export function matchCommitmentWhispers(
  findings: ReadonlyArray<{
    id: string;
    title: string;
    summary?: string | null;
    dueAt?: Date | null;
    action?: unknown;
    updatedAt?: Date | null;
  }>,
  context: { title?: string | null; participants?: unknown },
  limit: number = MEETING_LIMITS.localWhispersMax,
): CommitmentWhisper[] {
  const exactPhrases = new Set<string>();
  const exactEmails = new Set<string>();
  const participantTokens = new Set<string>();
  const titleTokens = new Set<string>();

  const rawParticipants = Array.isArray(context.participants) ? context.participants : [];
  for (const p of rawParticipants) {
    const name = typeof p === 'string'
      ? sanitizeTranscriptText(p, 120)
      : p && typeof p === 'object' && typeof (p as any).name === 'string'
        ? sanitizeTranscriptText((p as any).name, 120)
        : '';
    const email = p && typeof p === 'object' && typeof (p as any).email === 'string'
      ? String((p as any).email).trim().toLowerCase()
      : '';
    if (email && EMAIL_RE.test(email)) exactEmails.add(email);
    if (name && name.toLowerCase() !== UNKNOWN_SPEAKER.toLowerCase()) {
      const folded = foldDiacritics(name).replace(/\s+/g, ' ').trim();
      if (folded.length >= 3 && !WHISPER_STOP_WORDS.has(folded)) exactPhrases.add(folded);
      for (const tok of tokenizeSignalText(name)) participantTokens.add(tok);
    }
  }

  for (const tok of tokenizeSignalText(context.title ?? '')) {
    titleTokens.add(tok);
  }

  if (!exactPhrases.size && !exactEmails.size && !participantTokens.size && !titleTokens.size) {
    return [];
  }

  const scored: Array<{
    score: number;
    dueMs: number;
    updatedMs: number;
    whisper: CommitmentWhisper;
  }> = [];

  for (const f of findings) {
    const action = f.action && typeof f.action === 'object' ? (f.action as Record<string, unknown>) : null;
    const actionOwner = typeof action?.owner === 'string' ? action.owner : '';
    const actionMeetingTitle = typeof action?.meetingTitle === 'string' ? action.meetingTitle : '';
    const actionEmails = Array.isArray(action?.participantEmails)
      ? action!.participantEmails.filter((e): e is string => typeof e === 'string').map((e) => e.toLowerCase())
      : [];

    const haystack = foldDiacritics(
      [f.title, f.summary ?? '', actionOwner, actionMeetingTitle, ...actionEmails].join(' '),
    );

    let score = 0;
    for (const email of exactEmails) {
      if (actionEmails.includes(email) || haystack.includes(email)) score += 5;
    }
    for (const phrase of exactPhrases) {
      if (hasWholeToken(haystack, phrase)) score += 4;
    }
    for (const tok of participantTokens) {
      if (hasWholeToken(haystack, tok)) score += 2;
    }
    for (const tok of titleTokens) {
      if (hasWholeToken(haystack, tok)) score += 1;
    }

    if (score > 0) {
      const dueAt = f.dueAt instanceof Date && Number.isFinite(f.dueAt.getTime()) ? f.dueAt : null;
      const updatedMs = f.updatedAt instanceof Date && Number.isFinite(f.updatedAt.getTime()) ? f.updatedAt.getTime() : 0;
      scored.push({
        score,
        dueMs: dueAt ? dueAt.getTime() : Number.MAX_SAFE_INTEGER,
        updatedMs,
        whisper: { id: f.id, title: f.title, dueAt },
      });
    }
  }

  scored.sort((a, b) => {
    if (b.score !== a.score) return b.score - a.score;
    if (a.dueMs !== b.dueMs) return a.dueMs - b.dueMs;
    return b.updatedMs - a.updatedMs;
  });

  return scored.slice(0, Math.max(0, limit)).map((x) => x.whisper);
}

/**
 * Read-only lookup of active `open_loop` `NamedAgentFinding` rows owned by
 * `ownerId` that match this meeting's participants or title. Never throws.
 */
export async function findCommitmentWhispers(
  ownerId: string,
  context: { title?: string | null; participants?: unknown },
  limit: number = MEETING_LIMITS.localWhispersMax,
): Promise<CommitmentWhisper[]> {
  try {
    const rows = await prisma.namedAgentFinding.findMany({
      where: { ownerId, kind: 'open_loop', status: 'open' },
      orderBy: { updatedAt: 'desc' },
      take: 100,
      select: { id: true, title: true, summary: true, dueAt: true, action: true, updatedAt: true },
    });
    return matchCommitmentWhispers(rows, context, limit);
  } catch (err: any) {
    logger.warn(`meetings: commitment whisper lookup failed for owner ${ownerId.slice(0, 8)}: ${err?.message ?? err}`);
    return [];
  }
}

async function flushTranscriptCheckpoint(meetingId: string, ownerId: string, force: boolean): Promise<void> {
  try {
    const m = await prisma.meeting.findFirst({
      where: { id: meetingId, ownerId },
      select: { chatId: true, transcriptLineCount: true, checkpointThrough: true },
    });
    if (!m?.chatId) return;
    const pending = m.transcriptLineCount - m.checkpointThrough;
    if (pending <= 0) return;
    if (!force && pending < MEETING_LIMITS.checkpointLines) return;
    const lines = await loadLines(meetingId, { afterSeq: m.checkpointThrough, limit: 200 });
    if (!lines.length) return;
    const through = lines[lines.length - 1].seq;
    const claimed = await prisma.meeting.updateMany({
      where: { id: meetingId, checkpointThrough: m.checkpointThrough },
      data: { checkpointThrough: through },
    });
    if (claimed.count !== 1) return;
    try {
      await ops.postChatNote({
        ownerId,
        chatId: m.chatId,
        meetingId,
        kind: 'meeting_transcript',
        content: checkpointNote(lines),
        extra: { fromSeq: lines[0].seq, toSeq: through },
      });
    } catch (postErr: any) {
      await prisma.meeting.updateMany({
        where: { id: meetingId, checkpointThrough: through },
        data: { checkpointThrough: m.checkpointThrough },
      }).catch(() => undefined);
      throw postErr;
    }
  } catch (err: any) {
    logger.warn(`meetings: local transcript checkpoint failed for ${meetingId.slice(0, 8)}: ${err?.message ?? err}`);
  }
}

export function parseSpokenAt(raw: unknown, fallback: Date): Date {
  if (raw instanceof Date && Number.isFinite(raw.getTime())) return raw;
  if (typeof raw === 'number' && Number.isFinite(raw) && raw > 946_684_800_000 && raw < 4_102_444_800_000) {
    return new Date(raw);
  }
  if (typeof raw === 'string' && raw.trim()) {
    const ms = Date.parse(raw.trim());
    if (Number.isFinite(ms) && ms > 946_684_800_000 && ms < 4_102_444_800_000) {
      return new Date(ms);
    }
  }
  return fallback;
}

// ── Public Service API ───────────────────────────────────────────────────────

/**
 * POST /api/digby/meetings/local/start
 * Creates a bot-free local audio `Meeting` (`platform: 'local'`, `state: 'in_meeting'`)
 * respecting per-agent & per-owner live concurrency caps, and returns active
 * open-loop Commitment Whispers matching the meeting's participants/title.
 */
export async function startLocalMeeting(
  viewer: MeetingViewer,
  input: StartLocalMeetingInput = {},
  deps: LocalMeetingDeps = {},
) {
  if (meetingsDisabled()) throw new AppError(503, 'Meetings are switched off on this Digby right now.');
  if (namedAgentsDisabled()) throw new AppError(403, NAMED_AGENTS_DISABLED_MESSAGE);
  const scope = await scopeFor(viewer);
  const now = deps.now ? deps.now() : new Date();

  const title = sanitizeTranscriptText(input.title ?? '', MEETING_LIMITS.titleMax);
  const { agent, chatId } = await resolveAgentAndChat(scope.userId, {
    agentId: input.agentId,
    chatId: input.chatId,
    title,
  });

  const live = await prisma.meeting.findMany({
    where: { ownerId: scope.userId, state: { in: [...LIVE_MEETING_STATES] } },
    select: { id: true, agentId: true },
    take: 20,
  }) as Array<{ id: string; agentId: string }>;

  if (live.some((x) => x.agentId === agent.id)) {
    throw new AppError(409, `${agent.name} is already in a meeting. Finish or leave that one first.`);
  }
  if (live.length >= MEETING_LIMITS.liveMeetingsPerOwner) {
    throw new AppError(409, `Your agents can be in up to ${MEETING_LIMITS.liveMeetingsPerOwner} meetings at once.`);
  }

  const participants = normalizeLocalParticipants(input.participants, now);
  const meeting = await prisma.meeting.create({
    data: {
      ownerId: scope.userId,
      agentId: agent.id,
      chatId,
      platform: 'local',
      url: 'local://audio',
      urlRedacted: 'local://audio',
      title,
      source: 'manual',
      state: 'in_meeting',
      captionsSource: 'audio',
      participants: participants.length ? (participants as any) : null,
      joinedAt: now,
    },
    select: {
      id: true,
      agentId: true,
      chatId: true,
      title: true,
      state: true,
      platform: true,
      participants: true,
      joinedAt: true,
      createdAt: true,
    },
  });

  await ops.auditMeeting(scope.userId, 'agent.meeting_started', {
    agentId: agent.id,
    meetingId: meeting.id,
    platform: 'local',
    source: 'local',
  });

  const whispers = await findCommitmentWhispers(scope.userId, {
    title: meeting.title,
    participants: meeting.participants,
  });

  logger.info(`meetings: started bot-free local capture ${meeting.id.slice(0, 8)} for agent ${agent.id.slice(0, 8)}`);

  return {
    id: meeting.id,
    agentId: meeting.agentId,
    chatId: meeting.chatId,
    title: meeting.title,
    state: meeting.state,
    platform: 'local' as const,
    platformLabel: MEETING_PLATFORM_LABEL.local,
    whispers,
  };
}

/**
 * POST /api/digby/meetings/local/:id/lines
 * Ingests a bounded batch of locally transcribed lines into
 * `MeetingTranscriptLine` via `meeting-transcript.ts`, updates
 * `transcriptLineCount`, runs `runIncrementalPass` when the line threshold is
 * reached, and returns active Commitment Whispers.
 */
export async function appendLocalMeetingLines(
  viewer: MeetingViewer,
  meetingId: string,
  input: AppendLocalLinesInput,
  deps: LocalMeetingDeps = {},
) {
  const scope = await scopeFor(viewer);
  const now = deps.now ? deps.now() : new Date();

  const rawLines = Array.isArray(input?.lines) ? input.lines : [];
  if (rawLines.length === 0) {
    throw new AppError(400, 'At least one transcript line is required.');
  }
  if (rawLines.length > MEETING_LIMITS.localLinesPerBatch) {
    throw new AppError(400, `At most ${MEETING_LIMITS.localLinesPerBatch} lines may be ingested per request.`);
  }

  const row = await prisma.meeting.findFirst({
    where: { id: meetingId, ownerId: scope.userId },
    select: {
      id: true,
      ownerId: true,
      agentId: true,
      chatId: true,
      platform: true,
      title: true,
      state: true,
      transcriptLineCount: true,
      extractedThrough: true,
      participants: true,
    },
  });
  if (!row) throw meetingNotFound();
  if (row.platform !== 'local') {
    throw new AppError(409, 'This meeting is not a local audio capture session.');
  }
  if (row.state !== 'in_meeting') {
    throw new AppError(409, 'This local meeting has already ended.');
  }

  const prepared = rawLines.map((line) => ({
    speaker: String(line?.speaker ?? ''),
    text: String(line?.text ?? ''),
    source: 'audio' as const,
    spokenAt: parseSpokenAt(line?.spokenAt, now),
  }));

  const appended = await appendTranscriptLines(row.id, prepared, {
    ownerId: scope.userId,
    expectedState: 'in_meeting',
    maxLinesPerMeeting: MEETING_LIMITS.localMaxLinesPerMeeting,
    now,
  });

  if (appended.inserted > 0) {
    await flushTranscriptCheckpoint(row.id, scope.userId, false);
  }

  const shouldExtract =
    appended.inserted > 0 &&
    appended.transcriptLineCount - (row.extractedThrough ?? 0) >= MEETING_LIMITS.extractEveryLines;

  let incrementalPassRan = false;
  let incrementalPassScheduled = false;
  if (shouldExtract) {
    if (deps.awaitBackground) {
      incrementalPassRan = await runIncrementalPass(row.id, { deps: deps.finalizeDeps }).catch(() => false);
    } else {
      incrementalPassScheduled = scheduleIncrementalPass(row.id, deps.finalizeDeps);
    }
  }

  const whispers = await findCommitmentWhispers(scope.userId, {
    title: row.title,
    participants: appended.participants,
  });

  return {
    id: row.id,
    inserted: appended.inserted,
    transcriptLineCount: appended.transcriptLineCount,
    incrementalPassRan,
    incrementalPassScheduled,
    whispers,
  };
}

/**
 * POST /api/digby/meetings/local/:id/finish
 * Marks the local meeting ended (`state: 'ended'`, `endedAt: now`,
 * `endReason: 'owner_stopped'`) and triggers Phase 1D's `finalizeMeeting`
 * pipeline (summary + idempotent `NamedAgentFinding` commitments + bounded
 * draft-only follow-up email) with zero guest browser bot.
 */
export async function finishLocalMeeting(
  viewer: MeetingViewer,
  meetingId: string,
  deps: LocalMeetingDeps = {},
) {
  const scope = await scopeFor(viewer);
  const now = deps.now ? deps.now() : new Date();

  const row = await prisma.meeting.findFirst({
    where: { id: meetingId, ownerId: scope.userId },
    select: {
      id: true,
      ownerId: true,
      agentId: true,
      chatId: true,
      platform: true,
      title: true,
      state: true,
      endReason: true,
      endedAt: true,
      transcriptLineCount: true,
      summary: true,
      summaryPostedAt: true,
    },
  });
  if (!row) throw meetingNotFound();
  if (row.platform !== 'local') {
    throw new AppError(409, 'This meeting is not a local audio capture session.');
  }

  let endedNow = false;
  if (row.state === 'in_meeting') {
    const upd = await prisma.meeting.updateMany({
      where: { id: row.id, ownerId: scope.userId, state: 'in_meeting' },
      data: {
        state: 'ended',
        endedAt: now,
        endReason: 'owner_stopped',
      },
    });
    endedNow = upd.count === 1;
  }

  if (endedNow) {
    await flushTranscriptCheckpoint(row.id, scope.userId, true);
    await ops.auditMeeting(scope.userId, 'agent.meeting_left', {
      agentId: row.agentId,
      meetingId: row.id,
      reason: 'owner_stopped',
      platform: 'local',
    });
  }

  let finalized: 'delivered' | 'notice' | 'skipped' | 'failed' | 'queued';
  if (deps.awaitBackground) {
    finalized = await finalizeMeeting(row.id, deps.finalizeDeps);
  } else if (row.summaryPostedAt) {
    finalized = 'skipped';
  } else {
    finalized = scheduleFinalizeMeeting(row.id, deps.finalizeDeps) ? 'queued' : 'skipped';
  }

  const fresh = await prisma.meeting.findFirst({
    where: { id: row.id, ownerId: scope.userId },
    select: {
      id: true,
      agentId: true,
      chatId: true,
      title: true,
      state: true,
      endReason: true,
      endedAt: true,
      transcriptLineCount: true,
      summary: true,
      actionItems: true,
      decisions: true,
    },
  });

  return {
    id: fresh?.id ?? row.id,
    agentId: fresh?.agentId ?? row.agentId,
    chatId: fresh?.chatId ?? row.chatId,
    title: fresh?.title ?? row.title,
    state: fresh?.state ?? 'ended',
    endReason: fresh?.endReason ?? 'owner_stopped',
    endedAt: fresh?.endedAt ?? now,
    transcriptLineCount: fresh?.transcriptLineCount ?? row.transcriptLineCount,
    summary: fresh?.summary ?? null,
    actionItems: Array.isArray(fresh?.actionItems) ? fresh.actionItems : [],
    decisions: Array.isArray(fresh?.decisions) ? fresh.decisions : [],
    finalized,
  };
}

/**
 * Cron sweep for orphaned local audio sessions (`platform: 'local'`,
 * `state: 'in_meeting'`) whose client crashed, lost connectivity, or exceeded
 * `maxDurationMs` (4h) without calling `/finish`. Ends them atomically with an
 * explicit end reason, flushes any trailing transcript checkpoint, and triggers
 * finalization so agents, live slots, and 90-day transcript retention never
 * leak. Bounded per pass; never throws.
 */
export async function sweepStaleLocalMeetings(
  now: Date = new Date(),
  deps: LocalMeetingDeps = {},
  max = 20,
): Promise<number> {
  try {
    const idleCutoff = new Date(now.getTime() - MEETING_LIMITS.localIdleTimeoutMs);
    const maxCutoff = new Date(now.getTime() - MEETING_LIMITS.maxDurationMs);
    const stale = await prisma.meeting.findMany({
      where: {
        platform: 'local',
        state: 'in_meeting',
        OR: [
          { updatedAt: { lt: idleCutoff } },
          { joinedAt: { lt: maxCutoff } },
        ],
      },
      select: { id: true, ownerId: true, agentId: true, joinedAt: true, updatedAt: true },
      orderBy: { updatedAt: 'asc' },
      take: max,
    }) as Array<{ id: string; ownerId: string; agentId: string; joinedAt: Date | null; updatedAt: Date }>;

    let swept = 0;
    for (const row of stale) {
      const overMax = row.joinedAt instanceof Date && row.joinedAt.getTime() < maxCutoff.getTime();
      const reason = overMax ? 'max_duration' : 'local_idle_timeout';
      const upd = await prisma.meeting.updateMany({
        where: { id: row.id, ownerId: row.ownerId, platform: 'local', state: 'in_meeting' },
        data: { state: 'ended', endedAt: now, endReason: reason },
      });
      if (upd.count !== 1) continue;
      swept += 1;
      await flushTranscriptCheckpoint(row.id, row.ownerId, true);
      await ops.auditMeeting(row.ownerId, 'agent.meeting_left', {
        agentId: row.agentId,
        meetingId: row.id,
        reason,
        platform: 'local',
      });
      await finalizeMeeting(row.id, deps.finalizeDeps);
    }
    return swept;
  } catch (err: any) {
    logger.warn(`meetings: stale local meeting sweep failed: ${err?.message ?? err}`);
    return 0;
  }
}

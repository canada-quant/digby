/**
 * SUP-4 meetings — the transcript: reads, the meeting-chat checkpoints and
 * RETENTION.
 *
 * Lines live in meeting_transcript_lines (speaker, text, source, time, a
 * per-meeting seq). The meeting chat receives the transcript in CHECKPOINTS —
 * one note every `checkpointLines` lines or `checkpointMs` — so the chat is a
 * readable record (and the SUP-2 runtime's history) without a message per
 * caption line.
 *
 * Retention: MEETINGS_TRANSCRIPT_RETENTION_DAYS (default 90; 0 = keep). The
 * sweep deletes transcript LINES of meetings that ended before the cutoff and
 * the transcript checkpoint notes in their meeting chats; the meeting row, its
 * summary and its action items stay. Bounded per pass.
 */

import prisma from '../../../config/database';
import { AppError } from '../../../middleware/app-error';
import { MEETING_LIMITS, transcriptRetentionDays } from './meeting-limits';
import { UNKNOWN_SPEAKER, normalizeSpeaker } from './meeting-shared';

export interface TranscriptLine {
  seq: number;
  speaker: string;
  text: string;
  source: string;
  spokenAt: Date;
}

export interface MeetingParticipantRecord {
  name: string;
  email?: string;
  firstSeenAt: string;
}

export interface AppendTranscriptLineInput {
  speaker: string;
  text: string;
  source?: 'captions' | 'chat' | 'audio';
  spokenAt: Date;
}

export interface AppendTranscriptLinesResult {
  inserted: number;
  startSeq: number;
  transcriptLineCount: number;
  participants: MeetingParticipantRecord[];
}

const CONTROL_CHARS_RE = /[\u0000-\u001f\u007f-\u009f\u2028\u2029]+/g;
const GENERIC_SPEAKER_RE = /^(?:speaker \d+|you|me|remote|other|unknown speaker)$/i;

/** Strip NUL/control characters, collapse whitespace, trim, and bound length. Pure. */
export function sanitizeTranscriptText(raw: unknown, maxChars: number = MEETING_LIMITS.localLineMaxChars): string {
  return String(raw ?? '')
    .replace(CONTROL_CHARS_RE, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, maxChars);
}

/** Merge newly heard named speakers into a meeting's participant list (preserving emails). Pure. */
export function mergeMeetingParticipants(
  existing: unknown,
  names: Iterable<string>,
  at: Date,
  max: number = MEETING_LIMITS.localParticipantsMax,
): MeetingParticipantRecord[] {
  const list: MeetingParticipantRecord[] = Array.isArray(existing)
    ? (existing as Array<Record<string, unknown>>)
        .filter((p) => p && typeof p.name === 'string' && p.name.trim())
        .map((p) => ({
          name: sanitizeTranscriptText(p.name, 120),
          ...(typeof p.email === 'string' && p.email.trim() ? { email: p.email.trim().toLowerCase() } : {}),
          firstSeenAt: typeof p.firstSeenAt === 'string' && p.firstSeenAt ? p.firstSeenAt : at.toISOString(),
        }))
        .filter((p) => !!p.name)
    : [];
  const seen = new Set(list.map((p) => p.name.toLowerCase()));
  for (const raw of names) {
    const name = normalizeSpeaker(sanitizeTranscriptText(raw, 120));
    if (!name || name === UNKNOWN_SPEAKER || GENERIC_SPEAKER_RE.test(name) || seen.has(name.toLowerCase())) continue;
    if (list.length >= max) break;
    seen.add(name.toLowerCase());
    list.push({ name, firstSeenAt: at.toISOString() });
  }
  return list;
}

class TranscriptSeqConflict extends Error {}

/**
 * Atomically append a bounded batch of sanitized transcript lines to a meeting
 * (`meeting_transcript_lines`) and advance `meetings.transcriptLineCount` with
 * optimistic concurrency retry so concurrent batches never collide on `(meetingId, seq)`.
 */
export async function appendTranscriptLines(
  meetingId: string,
  lines: readonly AppendTranscriptLineInput[],
  opts: { ownerId?: string; expectedState?: string; maxLinesPerMeeting?: number; now?: Date } = {},
): Promise<AppendTranscriptLinesResult> {
  const now = opts.now ?? new Date();
  const maxLines = opts.maxLinesPerMeeting ?? MEETING_LIMITS.localMaxLinesPerMeeting;
  const cleanLines = lines
    .slice(0, MEETING_LIMITS.localLinesPerBatch)
    .map((l) => {
      const text = sanitizeTranscriptText(l.text, MEETING_LIMITS.localLineMaxChars);
      if (!text) return null;
      const speaker = normalizeSpeaker(sanitizeTranscriptText(l.speaker, 120));
      const spokenAt = l.spokenAt instanceof Date && Number.isFinite(l.spokenAt.getTime()) ? l.spokenAt : now;
      return {
        speaker,
        text,
        source: l.source ?? ('audio' as const),
        spokenAt,
      };
    })
    .filter((x): x is { speaker: string; text: string; source: 'captions' | 'chat' | 'audio'; spokenAt: Date } => x !== null);

  for (let attempt = 0; attempt < 3; attempt += 1) {
    try {
      return await prisma.$transaction(async (tx) => {
        const current = await tx.meeting.findFirst({
          where: { id: meetingId, ...(opts.ownerId ? { ownerId: opts.ownerId } : {}) },
          select: { id: true, state: true, transcriptLineCount: true, participants: true },
        }) as { id: string; state: string; transcriptLineCount: number; participants: unknown } | null;
        if (!current) throw new AppError(404, 'Meeting not found');
        if (opts.expectedState && current.state !== opts.expectedState) {
          throw new AppError(409, 'This local meeting is no longer active.');
        }
        const existingParticipants = mergeMeetingParticipants(current.participants, [], now);
        if (!cleanLines.length) {
          return {
            inserted: 0,
            startSeq: current.transcriptLineCount,
            transcriptLineCount: current.transcriptLineCount,
            participants: existingParticipants,
          };
        }
        const remaining = maxLines - current.transcriptLineCount;
        if (remaining <= 0) {
          throw new AppError(409, 'This meeting reached the maximum transcript length.');
        }
        const batch = cleanLines.slice(0, remaining);
        const mergedParticipants = mergeMeetingParticipants(
          current.participants,
          batch.map((l) => l.speaker),
          now,
        );
        const upd = await tx.meeting.updateMany({
          where: {
            id: meetingId,
            transcriptLineCount: current.transcriptLineCount,
            ...(opts.expectedState ? { state: opts.expectedState } : {}),
          },
          data: {
            transcriptLineCount: current.transcriptLineCount + batch.length,
            ...(mergedParticipants.length ? { participants: mergedParticipants as any } : {}),
          },
        });
        if (upd.count !== 1) throw new TranscriptSeqConflict();
        await tx.meetingTranscriptLine.createMany({
          data: batch.map((l, i) => ({
            meetingId,
            seq: current.transcriptLineCount + i + 1,
            speaker: l.speaker,
            text: l.text,
            source: l.source,
            spokenAt: l.spokenAt,
          })),
        });
        return {
          inserted: batch.length,
          startSeq: current.transcriptLineCount + 1,
          transcriptLineCount: current.transcriptLineCount + batch.length,
          participants: mergedParticipants,
        };
      });
    } catch (err) {
      if (err instanceof TranscriptSeqConflict && attempt < 2) continue;
      if (err instanceof TranscriptSeqConflict) {
        throw new AppError(409, 'Concurrent transcript update — retry this batch.');
      }
      throw err;
    }
  }
  throw new AppError(409, 'Concurrent transcript update — retry this batch.');
}

const LINE_SELECT = { seq: true, speaker: true, text: true, source: true, spokenAt: true } as const;

export async function loadLines(meetingId: string, opts: { afterSeq?: number; limit: number }): Promise<TranscriptLine[]> {
  return prisma.meetingTranscriptLine.findMany({
    where: { meetingId, seq: { gt: Math.max(0, opts.afterSeq ?? 0) } },
    orderBy: { seq: 'asc' },
    take: opts.limit,
    select: LINE_SELECT,
  }) as Promise<TranscriptLine[]>;
}

/** The newest `limit` lines, oldest first. */
export async function tailLines(meetingId: string, limit: number): Promise<TranscriptLine[]> {
  const rows = await prisma.meetingTranscriptLine.findMany({
    where: { meetingId },
    orderBy: { seq: 'desc' },
    take: limit,
    select: LINE_SELECT,
  }) as TranscriptLine[];
  return rows.reverse();
}

const hhmm = (d: Date) => `${String(d.getUTCHours()).padStart(2, '0')}:${String(d.getUTCMinutes()).padStart(2, '0')}`;

/** Lines as plain "Speaker: text" (the question context). Pure. */
export function renderTranscript(lines: readonly TranscriptLine[]): string {
  return lines.map((l) => `${l.source === 'chat' ? '(chat) ' : ''}${l.speaker}: ${l.text}`).join('\n');
}

/** One checkpoint note for the meeting chat. Pure. */
export function checkpointNote(lines: readonly TranscriptLine[]): string {
  if (!lines.length) return '';
  const first = lines[0].spokenAt;
  const last = lines[lines.length - 1].spokenAt;
  const body = lines.map((l) => `**${l.speaker.replace(/([*_`])/g, '\\$1')}**${l.source === 'chat' ? ' (chat)' : ''}: ${l.text.replace(/\n+/g, ' ')}`).join('\n');
  return `_Transcript ${hhmm(first)}–${hhmm(last)} UTC_\n\n${body}`;
}

/**
 * Retention sweep. Returns how many lines and notes were removed. Bounded:
 * at most `maxMeetings` meetings a pass. Never throws.
 */
export async function runMeetingRetentionOnce(now = new Date(), opts: { days?: number; maxMeetings?: number } = {}): Promise<{ lines: number; notes: number }> {
  const days = opts.days ?? transcriptRetentionDays();
  if (!days) return { lines: 0, notes: 0 };
  const cutoff = new Date(now.getTime() - days * 86_400_000);
  try {
    const old = await prisma.meeting.findMany({
      where: { endedAt: { not: null, lt: cutoff }, transcriptLineCount: { gt: 0 } },
      select: { id: true, chatId: true },
      take: opts.maxMeetings ?? 50,
      orderBy: { endedAt: 'asc' },
    }) as Array<{ id: string; chatId: string | null }>;
    let lines = 0;
    let notes = 0;
    for (const m of old) {
      const del = await prisma.meetingTranscriptLine.deleteMany({ where: { meetingId: m.id } });
      lines += del.count;
      if (m.chatId) {
        const n = await prisma.crossModelMessage.deleteMany({
          where: { chatId: m.chatId, role: 'assistant', metadata: { path: ['kind'], equals: 'meeting_transcript' } },
        });
        notes += n.count;
      }
      await prisma.meeting.updateMany({ where: { id: m.id }, data: { transcriptLineCount: 0 } });
    }
    return { lines, notes };
  } catch {
    return { lines: 0, notes: 0 };
  }
}

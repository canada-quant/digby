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
import { transcriptRetentionDays } from './meeting-limits';

export interface TranscriptLine {
  seq: number;
  speaker: string;
  text: string;
  source: string;
  spokenAt: Date;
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

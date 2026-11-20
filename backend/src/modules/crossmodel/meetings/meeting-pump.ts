/**
 * SUP-4 meetings — the PUMP: polls a live meeting's events from the browser
 * service and applies them to the meeting record.
 *
 * One pass (`pumpMeetingOnce`):
 *   1. read events after the meeting's cursor;
 *   2. fold them: state changes (meeting-state.ts), transcript lines (captions,
 *      chat, and — when the gated fallback is on — speech-to-text of audio
 *      segments), participants, questions addressed to the agent, notices;
 *   3. persist lines + cursor + state in ONE transaction guarded on the cursor
 *      it read (two pumps can never apply the same events twice);
 *   4. side effects after the commit: the "joined" note, questions handed to
 *      the agent (meeting-answer.ts), transcript checkpoints into the meeting
 *      chat, the incremental action-item pass every N lines, and — at the end —
 *      the summary (meeting-finalize.ts).
 *
 * "Digby leave" is handled by the browser service itself (it leaves at once,
 * with no round trip); the pump only records the `leave_command` ending.
 *
 * WHO RUNS IT. A LEASE on the meeting row (pumpOwner / pumpLeaseUntil): the
 * process that started the meeting runs the loop; the `meetings` cron
 * (worker.ts) picks up any live meeting whose lease lapsed (a restarted
 * process), so a meeting is never orphaned and never pumped twice at once.
 */

import { hostname } from 'os';
import { randomUUID } from 'crypto';
import prisma from '../../../config/database';
import logger from '../../../utils/logger';
import { frameMeetingQuestion, ownerFirstName } from './meeting-answer';
import { meetingClient, type BrowserMeetingEvent, type MeetingClient } from './meeting-client';
import type { UtilityChatFn } from './meeting-extract';
import { finalizeMeeting, runIncrementalPass } from './meeting-finalize';
import { MEETING_LIMITS, isLiveMeetingState, type MeetingState } from './meeting-limits';
import * as ops from './meeting-ops';
import { MEETING_PLATFORM_LABEL, UNKNOWN_SPEAKER, addressedQuestion, diarizedSpeakerName, isLeaveCommand, normalizeSpeaker, type MeetingPlatform } from './meeting-shared';
import { endReasonSentence, isTerminal, nextMeetingState } from './meeting-state';
import { checkpointNote, loadLines, renderTranscript, tailLines } from './meeting-transcript';

export interface PumpDeps {
  client?: MeetingClient;
  utilityChat?: UtilityChatFn;
  now?: () => number;
  /** Speech-to-text for audio segments (tests inject a fake). */
  transcribe?: typeof ops.transcribeSegment;
}

/** Per-loop memory (in process): rate limits and failure counting. */
export interface PumpMemory {
  failures: number;
  lastAskAt: number;
  lastCheckpointAt: number;
}

export const newPumpMemory = (now = Date.now()): PumpMemory => ({ failures: 0, lastAskAt: 0, lastCheckpointAt: now });

export const WAKE_WORDS = ['digby'];

interface NewLine { speaker: string; text: string; source: 'captions' | 'chat' | 'audio'; spokenAt: Date }

const PUMP_SELECT = {
  id: true, ownerId: true, agentId: true, chatId: true, platform: true, title: true, state: true, eventCursor: true,
  transcriptLineCount: true, checkpointThrough: true, participants: true, joinedAt: true, answersCount: true,
  captionsSource: true, summaryPostedAt: true,
} as const;

type PumpRow = {
  id: string; ownerId: string; agentId: string; chatId: string | null; platform: string; title: string; state: string;
  eventCursor: number; transcriptLineCount: number; checkpointThrough: number; participants: unknown; joinedAt: Date | null;
  answersCount: number; captionsSource: string; summaryPostedAt: Date | null;
};

function mergeParticipants(existing: unknown, names: Iterable<string>, at: Date): Array<{ name: string; firstSeenAt: string }> {
  const list = Array.isArray(existing) ? (existing as Array<{ name: string; firstSeenAt: string }>).filter((p) => p && typeof p.name === 'string') : [];
  const seen = new Set(list.map((p) => p.name.toLowerCase()));
  for (const raw of names) {
    const name = normalizeSpeaker(raw);
    if (!name || name === UNKNOWN_SPEAKER || /^speaker \d+$/i.test(name) || seen.has(name.toLowerCase())) continue;
    seen.add(name.toLowerCase());
    list.push({ name, firstSeenAt: at.toISOString() });
    if (list.length >= 200) break;
  }
  return list;
}

class CursorMoved extends Error {}

/** One pass. `done` = the meeting is over and its summary was handled. Never throws. */
export async function pumpMeetingOnce(meetingId: string, deps: PumpDeps = {}, mem: PumpMemory = newPumpMemory()): Promise<{ done: boolean; processed: number }> {
  const client = deps.client ?? meetingClient();
  const now = () => new Date((deps.now ?? Date.now)());
  const m = await prisma.meeting.findUnique({ where: { id: meetingId }, select: PUMP_SELECT }) as PumpRow | null;
  if (!m) return { done: true, processed: 0 };
  if (isTerminal(m.state)) {
    if (!m.summaryPostedAt) await finalizeMeeting(meetingId, { utilityChat: deps.utilityChat });
    return { done: true, processed: 0 };
  }

  const page = await client.events(meetingId, m.eventCursor);
  if (!page.ok) {
    mem.failures += 1;
    const lost = page.status === 404 || mem.failures >= MEETING_LIMITS.pumpMaxFailures;
    if (!lost) return { done: false, processed: 0 };
    logger.warn(`meetings: meeting ${meetingId.slice(0, 8)} lost by the browser service (${page.status ?? '-'}: ${page.error})`);
    await applyEnd(m, 'lost', page.status === 404 ? 'the browser service no longer has this meeting' : 'the browser service stopped answering', now());
    await finalizeMeeting(meetingId, { utilityChat: deps.utilityChat });
    return { done: true, processed: 0 };
  }
  mem.failures = 0;
  const events = page.data.events ?? [];
  if (!events.length) return { done: false, processed: 0 };

  // ── fold ──
  let state = m.state as MeetingState;
  let everJoined = !!m.joinedAt;
  let joinedNow = false;
  let endReason: string | null = null;
  let error: string | null = null;
  const lines: NewLine[] = [];
  const names = new Set<string>();
  const questions: Array<{ asker: string; question: string }> = [];
  const notices: string[] = [];
  let captionsSource = m.captionsSource;
  const transcribe = deps.transcribe ?? ops.transcribeSegment;

  for (const ev of events as BrowserMeetingEvent[]) {
    switch (ev.type) {
      case 'state':
      case 'ended': {
        const change = nextMeetingState(state, everJoined, ev);
        if (!change) break;
        state = change.state;
        if (change.joined) { everJoined = true; joinedNow = true; }
        if (change.endReason) endReason = change.endReason;
        if (change.error) error = change.error;
        break;
      }
      case 'caption': {
        const speaker = normalizeSpeaker(ev.speaker);
        const text = String(ev.text ?? '').trim().slice(0, 4000);
        if (!text) break;
        names.add(speaker);
        lines.push({ speaker, text, source: 'captions', spokenAt: new Date(Number(ev.startedAt) || ev.at) });
        break;
      }
      case 'chat': {
        if (ev.self) break; // the agent's own announcement / answers
        const sender = normalizeSpeaker(ev.sender);
        const text = String(ev.text ?? '').trim().slice(0, 4000);
        if (!text) break;
        names.add(sender);
        lines.push({ speaker: sender, text, source: 'chat', spokenAt: new Date(ev.at) });
        if (isLeaveCommand(text, { wakeWords: WAKE_WORDS })) break; // the browser service is already leaving
        const q = addressedQuestion(text, WAKE_WORDS);
        if (q) questions.push({ asker: sender, question: q });
        break;
      }
      case 'participants':
        for (const n of ev.names ?? []) names.add(n);
        break;
      case 'audio': {
        try {
          const segs = await transcribe(Buffer.from(String(ev.dataBase64 ?? ''), 'base64'), ev.mime);
          for (const s of segs) {
            const text = s.text.trim();
            if (text) lines.push({ speaker: s.speaker ? diarizedSpeakerName(s.speaker) : UNKNOWN_SPEAKER, text: text.slice(0, 4000), source: 'audio', spokenAt: new Date((Number(ev.startedAt) || ev.at) + s.offsetMs) });
          }
          captionsSource = 'audio';
        } catch (err: any) {
          logger.warn(`meetings: audio segment for ${meetingId.slice(0, 8)} not transcribed (${String(err?.message ?? err).slice(0, 120)})`);
        }
        break;
      }
      case 'notice':
        if (ev.code === 'captions_unavailable') { notices.push('captions_unavailable'); if (captionsSource === 'captions') captionsSource = 'none'; }
        if (ev.code === 'audio_capture_started') captionsSource = 'audio';
        if (ev.code === 'selector_set') logger.info(`meetings: meeting ${meetingId.slice(0, 8)} using selector set ${String(ev.detail ?? '').slice(0, 40)}`);
        if (ev.code === 'announce_failed') logger.warn(`meetings: meeting ${meetingId.slice(0, 8)} announcement not posted (${String(ev.detail ?? '').slice(0, 80)})`);
        break;
      default:
        break;
    }
  }

  // ── persist (guarded on the cursor we read) ──
  const at = now();
  const startSeq = m.transcriptLineCount;
  try {
    await prisma.$transaction(async (tx) => {
      const upd = await tx.meeting.updateMany({
        where: { id: meetingId, eventCursor: m.eventCursor },
        data: {
          eventCursor: page.data.nextSeq,
          transcriptLineCount: startSeq + lines.length,
          state,
          captionsSource,
          participants: mergeParticipants(m.participants, names, at) as any,
          ...(joinedNow ? { joinedAt: at } : {}),
          ...(endReason ? { endReason, endedAt: at, pumpLeaseUntil: null } : {}),
          ...(error ? { error } : {}),
        },
      });
      if (upd.count !== 1) throw new CursorMoved();
      if (lines.length) {
        await tx.meetingTranscriptLine.createMany({
          data: lines.map((l, i) => ({ meetingId, seq: startSeq + i + 1, speaker: l.speaker, text: l.text, source: l.source, spokenAt: l.spokenAt })),
        });
      }
    });
  } catch (err: any) {
    if (err instanceof CursorMoved) return { done: false, processed: 0 };
    throw err;
  }

  // ── side effects ──
  const label = MEETING_PLATFORM_LABEL[m.platform as MeetingPlatform] ?? 'meeting';
  if (joinedNow && m.chatId) {
    await ops.postChatNote({ ownerId: m.ownerId, chatId: m.chatId, meetingId, kind: 'meeting_notice', content: `Joined ${m.title ? `"${m.title}"` : `the ${label} meeting`} and taking notes. Anyone can type "Digby leave" in the meeting chat to remove me.` });
    await ops.auditMeeting(m.ownerId, 'agent.meeting_joined', { agentId: m.agentId, meetingId, platform: m.platform });
  }
  if (notices.includes('captions_unavailable') && m.chatId) {
    await ops.postChatNote({ ownerId: m.ownerId, chatId: m.chatId, meetingId, kind: 'meeting_notice', content: captionsSource === 'audio' ? 'Live captions could not be turned on, so I am transcribing the meeting audio instead.' : 'Live captions could not be turned on in this meeting, so I can only note the meeting chat.' });
  }
  if (state === 'joined') {
    for (const q of questions) await askAgent(m, q, mem, deps);
  }
  const ended = isTerminal(state);
  await maybeCheckpoint(meetingId, mem, deps, ended);
  if (!ended && lines.length) await runIncrementalPass(meetingId, { deps: { utilityChat: deps.utilityChat } }).catch(() => false);
  if (ended) {
    if (everJoined) await ops.auditMeeting(m.ownerId, 'agent.meeting_left', { agentId: m.agentId, meetingId, reason: endReason });
    if (m.chatId && everJoined) await ops.postChatNote({ ownerId: m.ownerId, chatId: m.chatId, meetingId, kind: 'meeting_notice', content: endReasonSentence(endReason) });
    await finalizeMeeting(meetingId, { utilityChat: deps.utilityChat });
    return { done: true, processed: events.length };
  }
  return { done: false, processed: events.length };
}

async function applyEnd(m: PumpRow, reason: string, detail: string, at: Date): Promise<void> {
  const change = nextMeetingState(m.state as MeetingState, !!m.joinedAt, { type: 'ended', reason, detail });
  if (!change) return;
  await prisma.meeting.updateMany({
    where: { id: m.id, state: m.state },
    data: { state: change.state, endReason: reason, endedAt: at, pumpLeaseUntil: null, ...(change.error ? { error: change.error } : {}) },
  });
  if (m.joinedAt) await ops.auditMeeting(m.ownerId, 'agent.meeting_left', { agentId: m.agentId, meetingId: m.id, reason });
}

/** Write a transcript checkpoint into the meeting chat when enough lines (or time) have gathered. */
async function maybeCheckpoint(meetingId: string, mem: PumpMemory, deps: PumpDeps, force: boolean): Promise<void> {
  const m = await prisma.meeting.findUnique({ where: { id: meetingId }, select: { ownerId: true, chatId: true, transcriptLineCount: true, checkpointThrough: true } });
  if (!m?.chatId) return;
  const pending = m.transcriptLineCount - m.checkpointThrough;
  if (pending <= 0) return;
  const nowMs = (deps.now ?? Date.now)();
  if (!force && pending < MEETING_LIMITS.checkpointLines && nowMs - mem.lastCheckpointAt < MEETING_LIMITS.checkpointMs) return;
  const lines = await loadLines(meetingId, { afterSeq: m.checkpointThrough, limit: 200 });
  if (!lines.length) return;
  const through = lines[lines.length - 1].seq;
  const claimed = await prisma.meeting.updateMany({ where: { id: meetingId, checkpointThrough: m.checkpointThrough }, data: { checkpointThrough: through } });
  if (claimed.count !== 1) return;
  mem.lastCheckpointAt = nowMs;
  await ops.postChatNote({ ownerId: m.ownerId, chatId: m.chatId, meetingId, kind: 'meeting_transcript', content: checkpointNote(lines), extra: { fromSeq: lines[0].seq, toSeq: through } });
}

/** Hand one addressed question to the agent (bounded, rate-limited, only while it is active and answering is on). */
async function askAgent(m: PumpRow, q: { asker: string; question: string }, mem: PumpMemory, deps: PumpDeps): Promise<void> {
  if (!m.chatId) return;
  const nowMs = (deps.now ?? Date.now)();
  if (nowMs - mem.lastAskAt < MEETING_LIMITS.answerGapMs) return;
  const [agent, settings, owner] = await Promise.all([
    prisma.namedAgent.findFirst({ where: { id: m.agentId, ownerId: m.ownerId, archivedAt: null }, select: { status: true } }),
    prisma.namedAgentMeetingSettings.findUnique({ where: { agentId: m.agentId }, select: { answerQuestions: true } }),
    prisma.user.findUnique({ where: { id: m.ownerId }, select: { firstName: true, name: true } }),
  ]);
  if (!agent || agent.status !== 'active') return;
  if (settings && settings.answerQuestions === false) return;
  const counted = await prisma.meeting.updateMany({ where: { id: m.id, answersCount: { lt: MEETING_LIMITS.answersPerMeeting } }, data: { answersCount: { increment: 1 } } });
  if (counted.count !== 1) return;
  mem.lastAskAt = nowMs;
  const tail = await tailLines(m.id, 120);
  const content = frameMeetingQuestion({
    meetingId: m.id,
    title: m.title,
    platformLabel: MEETING_PLATFORM_LABEL[m.platform as MeetingPlatform] ?? 'meeting',
    asker: q.asker,
    question: q.question,
    transcript: renderTranscript(tail),
    ownerFirstName: ownerFirstName(owner),
  });
  await ops.sendQuestionRun({ ownerId: m.ownerId, chatId: m.chatId, content });
}

// ── The loop and its lease ───────────────────────────────────────────────────

export const PUMP_OWNER = `${hostname()}:${process.pid}:${randomUUID().slice(0, 8)}`;
const running = new Set<string>();

/** Is a pump loop for this meeting running in THIS process? */
export function pumpRunningHere(meetingId: string): boolean {
  return running.has(meetingId);
}

/**
 * Run the pump for a meeting until it is over, holding the lease. Returns
 * immediately when another process holds a live lease. Never throws.
 */
export async function runPumpLoop(meetingId: string, opts: { deps?: PumpDeps; tickMs?: number; owner?: string; maxPasses?: number } = {}): Promise<'done' | 'not_claimed' | 'lease_lost' | 'stopped'> {
  if (running.has(meetingId)) return 'not_claimed';
  const owner = opts.owner ?? PUMP_OWNER;
  const tick = opts.tickMs ?? MEETING_LIMITS.pumpTickMs;
  const nowMs = () => (opts.deps?.now ?? Date.now)();
  const lease = () => new Date(nowMs() + MEETING_LIMITS.pumpLeaseMs);
  const claim = await prisma.meeting.updateMany({
    where: { id: meetingId, OR: [{ pumpLeaseUntil: null }, { pumpLeaseUntil: { lt: new Date(nowMs()) } }, { pumpOwner: owner }] },
    data: { pumpOwner: owner, pumpLeaseUntil: lease() },
  }).catch(() => ({ count: 0 }));
  if (claim.count !== 1) return 'not_claimed';
  running.add(meetingId);
  const mem = newPumpMemory(nowMs());
  try {
    for (let pass = 0; opts.maxPasses === undefined || pass < opts.maxPasses; pass += 1) {
      let r: { done: boolean; processed: number };
      try {
        r = await pumpMeetingOnce(meetingId, opts.deps ?? {}, mem);
      } catch (err: any) {
        logger.warn(`meetings: pump pass for ${meetingId.slice(0, 8)} failed: ${err?.message ?? err}`);
        r = { done: false, processed: 0 };
      }
      if (r.done) return 'done';
      const renewed = await prisma.meeting.updateMany({ where: { id: meetingId, pumpOwner: owner }, data: { pumpLeaseUntil: lease() } }).catch(() => ({ count: 0 }));
      if (renewed.count !== 1) return 'lease_lost';
      if (r.processed === 0) await new Promise((res) => setTimeout(res, tick));
    }
    return 'stopped';
  } finally {
    running.delete(meetingId);
    await prisma.meeting.updateMany({ where: { id: meetingId, pumpOwner: owner }, data: { pumpLeaseUntil: null } }).catch(() => undefined);
  }
}

/** Start the loop in the background (the API process that started the meeting; the cron for orphans). */
export function startPumpInBackground(meetingId: string, deps?: PumpDeps): void {
  void runPumpLoop(meetingId, { deps }).catch((err) => logger.warn(`meetings: pump loop for ${meetingId.slice(0, 8)} ended: ${err?.message ?? err}`));
}

/** Pick up live meetings whose lease lapsed (and ended ones still owed a summary). Bounded. */
export async function resumeOrphanedPumps(now = new Date(), max = 20): Promise<number> {
  const rows = await prisma.meeting.findMany({
    where: {
      OR: [{ state: { in: ['joining', 'lobby', 'joined', 'leaving'] } }, { state: { in: ['ended', 'failed'] }, summaryPostedAt: null }],
      AND: [{ OR: [{ pumpLeaseUntil: null }, { pumpLeaseUntil: { lt: now } }] }],
    },
    select: { id: true, state: true },
    orderBy: { updatedAt: 'asc' },
    take: max,
  }) as Array<{ id: string; state: string }>;
  let n = 0;
  for (const r of rows) {
    if (running.has(r.id)) continue;
    if (!isLiveMeetingState(r.state) && !isTerminal(r.state)) continue;
    startPumpInBackground(r.id);
    n += 1;
  }
  return n;
}

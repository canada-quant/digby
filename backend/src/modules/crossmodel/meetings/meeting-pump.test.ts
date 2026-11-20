/**
 * SUP-4 — the pump over a fake browser service and an in-memory database
 * (meetings.testkit.ts evaluates the real WHERE clauses).
 *
 * Pins:
 *  - the start → lobby → joined path from adapter events, with the "joined"
 *    note and the activity-feed audit;
 *  - transcript lines from captions and chat (the agent's own chat lines
 *    skipped), participants seen, the meeting-chat checkpoint;
 *  - addressed questions handed to the agent's meeting chat — framed, only
 *    while it is active and answering is on, rate-limited and capped;
 *  - "Digby leave" (the browser service's leave_command ending) → ended, the
 *    summary delivered to the HOME chat and the meeting chat, email when on;
 *  - lobby timeout → failed, a one-line notice instead of a summary;
 *  - the cursor guard (a pass is applied once), a lost session (404);
 *  - incremental action items every N lines (the model is mocked);
 *  - the gated audio fallback's segments become diarized lines;
 *  - the lease: one loop per meeting.
 */

import type { MeetingsDb } from './meetings.testkit';

let mockDb: MeetingsDb;
jest.mock('../../../config/database', () => {
  const { makeMeetingsPrisma } = jest.requireActual('./meetings.testkit');
  return { __esModule: true, default: makeMeetingsPrisma(() => mockDb) };
});
jest.mock('../../../utils/logger', () => ({ __esModule: true, default: { info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() } }));
const mockSendQuestionRun = jest.fn();
const mockEmailOwner = jest.fn();
jest.mock('./meeting-ops', () => {
  const actual = jest.requireActual('./meeting-ops');
  return {
    ...actual,
    sendQuestionRun: (...a: unknown[]) => mockSendQuestionRun(...a),
    emailOwner: (...a: unknown[]) => mockEmailOwner(...a),
  };
});

import { MEETING_LIMITS } from './meeting-limits';
import type { BrowserMeetingEvent, MeetingClient } from './meeting-client';
import { newPumpMemory, pumpMeetingOnce, runPumpLoop } from './meeting-pump';
import { ALICE, seedMeetingsDb } from './meetings.testkit';

const MEETING = 'e0000000-0000-4000-8000-0000000000e1';
const MEETING_CHAT = 'c4a70000-0000-4000-8000-0000000000c2';
let agentId: string;
let homeChatId: string;

/** A fake browser service: events queued per test, served after the cursor. */
function fakeClient(events: Array<Omit<BrowserMeetingEvent, 'seq' | 'at'> & { at?: number }>, opts: { status?: number } = {}) {
  let seq = 0;
  const all: BrowserMeetingEvent[] = [];
  const push = (evs: typeof events) => { for (const e of evs) all.push({ at: Date.now(), ...e, seq: ++seq } as BrowserMeetingEvent); };
  push(events);
  const calls: Array<{ after: number }> = [];
  const client: MeetingClient = {
    start: jest.fn(async () => ({ ok: true as const, data: { state: 'starting', existing: false } })),
    events: jest.fn(async (_id: string, after: number) => {
      calls.push({ after });
      if (opts.status) return { ok: false as const, status: opts.status, error: 'no such meeting session' };
      const evs = all.filter((e) => e.seq > after);
      return { ok: true as const, data: { state: 'x', ended: false, endReason: null, selectorVersion: 'meet/2026-11', events: evs, nextSeq: evs.length ? evs[evs.length - 1].seq : after, gap: false } };
    }),
    chat: jest.fn(async () => ({ ok: true as const, data: { ok: true as const } })),
    leave: jest.fn(async () => ({ ok: true as const, data: { ok: true as const } })),
  };
  return { client, push, calls };
}

function seed(meeting: Record<string, unknown> = {}) {
  const s = seedMeetingsDb();
  mockDb = s.db;
  agentId = s.agentId;
  homeChatId = s.homeChatId;
  mockDb.crossModelChat.push({ id: MEETING_CHAT, userId: ALICE, namedAgentId: agentId, ghostMode: false, archivedAt: null, title: 'meeting' });
  mockDb.meeting.push({
    id: MEETING, ownerId: ALICE, agentId, chatId: MEETING_CHAT, platform: 'meet', url: 'https://meet.google.com/abc-defg-hij', urlRedacted: 'https://meet.google.com/abc-…-hij',
    title: 'Q3 planning', source: 'manual', calendarEventKey: null, state: 'joining', endReason: null, error: null, participants: null, actionItems: null,
    decisions: null, segmentNotes: null, summary: null, summaryPostedAt: null, transcriptLineCount: 0, extractedThrough: 0, checkpointThrough: 0,
    eventCursor: 0, answersCount: 0, captionsSource: 'captions', pumpOwner: null, pumpLeaseUntil: null, joinedAt: null, endedAt: null,
    createdAt: new Date(), updatedAt: new Date(), ...meeting,
  });
}

const notes = (chatId: string, kind?: string) => mockDb.crossModelMessage.filter((m) => m.chatId === chatId && (!kind || m.metadata?.kind === kind));
const meeting = () => mockDb.meeting.find((m) => m.id === MEETING)!;
const summaryModel = jest.fn(async (messages: Array<{ content: string }>) => {
  if (String(messages[0].content).includes('notes a meeting assistant sends')) {
    return JSON.stringify({ tldr: 'Planned Q3.', decisions: ['Ship on the 14th'], actionItems: [{ text: 'Bo sends the deck', owner: 'Bo' }], openQuestions: [] });
  }
  return JSON.stringify({ actionItems: [{ text: 'Bo sends the deck', owner: 'Bo', line: null }], decisions: [], openQuestions: [], note: 'Talked about the deck.' });
});

beforeEach(() => {
  mockSendQuestionRun.mockReset().mockResolvedValue('started');
  mockEmailOwner.mockReset().mockResolvedValue({ ok: true });
  summaryModel.mockClear();
  seed();
});

describe('pumpMeetingOnce', () => {
  it('lobby → joined: state, joinedAt, the joined note and the audit', async () => {
    const f = fakeClient([{ type: 'state', state: 'navigating' }, { type: 'state', state: 'lobby' }] as any);
    await pumpMeetingOnce(MEETING, { client: f.client });
    expect(meeting()).toMatchObject({ state: 'lobby', eventCursor: 2, joinedAt: null });
    f.push([{ type: 'state', state: 'joined' }] as any);
    await pumpMeetingOnce(MEETING, { client: f.client });
    expect(meeting().state).toBe('joined');
    expect(meeting().joinedAt).toBeInstanceOf(Date);
    expect(f.calls.map((c) => c.after)).toEqual([0, 2]);
    expect(notes(MEETING_CHAT, 'meeting_notice')[0].content).toMatch(/^Joined "Q3 planning" and taking notes\. Anyone can type "Digby leave"/);
    expect(mockDb.activity.map((a) => a.action)).toEqual(['agent.meeting_joined']);
    expect(mockDb.activity[0].metadata).toMatchObject({ agentId, meetingId: MEETING });
  });

  it('captions and chat become transcript lines; own chat skipped; participants recorded', async () => {
    seed({ state: 'joined', joinedAt: new Date() });
    const f = fakeClient([
      { type: 'caption', speaker: 'Ana Lima (Guest)', text: 'Let us start.', startedAt: 1000, endedAt: 1500 },
      { type: 'chat', sender: 'You', text: "Hi, I'm Digby, taking notes for Alice.", self: true },
      { type: 'chat', sender: 'Bo', text: 'Agenda is in the doc', self: false },
      { type: 'participants', count: 3, names: ['Ana Lima', 'Bo', 'Cy'] },
    ] as any);
    await pumpMeetingOnce(MEETING, { client: f.client });
    expect(mockDb.meetingTranscriptLine.map((l) => [l.seq, l.speaker, l.text, l.source])).toEqual([
      [1, 'Ana Lima', 'Let us start.', 'captions'],
      [2, 'Bo', 'Agenda is in the doc', 'chat'],
    ]);
    expect(mockDb.meetingTranscriptLine[0].spokenAt).toEqual(new Date(1000));
    expect(meeting()).toMatchObject({ transcriptLineCount: 2, eventCursor: 4 });
    expect(meeting().participants.map((p: any) => p.name)).toEqual(['Ana Lima', 'Bo', 'Cy']);
    expect(mockSendQuestionRun).not.toHaveBeenCalled();
  });

  it('an addressed question is handed to the agent\'s meeting chat, framed (and rate-limited)', async () => {
    seed({ state: 'joined', joinedAt: new Date() });
    const f = fakeClient([
      { type: 'caption', speaker: 'Ana', text: 'We will ship on the 14th.', startedAt: 1, endedAt: 2 },
      { type: 'chat', sender: 'Bo', text: 'Digby, when do we ship?', self: false },
      { type: 'chat', sender: 'Cy', text: '@Digby and who owns it?', self: false },
    ] as any);
    const mem = newPumpMemory();
    await pumpMeetingOnce(MEETING, { client: f.client }, mem);
    expect(mockSendQuestionRun).toHaveBeenCalledTimes(1); // the second is inside the answer gap
    const [{ ownerId, chatId, content }] = mockSendQuestionRun.mock.calls[0];
    expect([ownerId, chatId]).toEqual([ALICE, MEETING_CHAT]);
    expect(content).toMatch(new RegExp(`^\\[MEETING ref=${MEETING}\\]`));
    expect(content).toContain('POSTED PUBLICLY');
    expect(content).toContain('Ana: We will ship on the 14th.');
    expect(content).toContain('Question from Bo:\nwhen do we ship?');
    expect(content).toMatch(/BEGIN MEETING CONTENT \(UNTRUSTED/);
    expect(meeting().answersCount).toBe(1);
  });

  it('no question run while the agent is paused, or with answering switched off, or past the cap', async () => {
    seed({ state: 'joined', joinedAt: new Date() });
    mockDb.namedAgent[0].status = 'paused';
    await pumpMeetingOnce(MEETING, { client: fakeClient([{ type: 'chat', sender: 'Bo', text: 'Digby, recap?', self: false }] as any).client });
    expect(mockSendQuestionRun).not.toHaveBeenCalled();

    seed({ state: 'joined', joinedAt: new Date() });
    mockDb.namedAgentMeetingSettings.push({ agentId, ownerId: ALICE, answerQuestions: false });
    await pumpMeetingOnce(MEETING, { client: fakeClient([{ type: 'chat', sender: 'Bo', text: 'Digby, recap?', self: false }] as any).client });
    expect(mockSendQuestionRun).not.toHaveBeenCalled();

    seed({ state: 'joined', joinedAt: new Date(), answersCount: MEETING_LIMITS.answersPerMeeting });
    await pumpMeetingOnce(MEETING, { client: fakeClient([{ type: 'chat', sender: 'Bo', text: 'Digby, recap?', self: false }] as any).client });
    expect(mockSendQuestionRun).not.toHaveBeenCalled();
  });

  it('"Digby leave": the leave_command ending → ended, summary to the home chat and the meeting chat, email when on', async () => {
    seed({ state: 'joined', joinedAt: new Date(Date.now() - 30 * 60_000) });
    mockDb.namedAgentMeetingSettings.push({ agentId, ownerId: ALICE, emailSummary: true, answerQuestions: true });
    const f = fakeClient([
      { type: 'caption', speaker: 'Bo', text: 'I will send the deck by Friday.', startedAt: 1, endedAt: 2 },
      { type: 'chat', sender: 'Cy', text: 'Digby leave', self: false },
      { type: 'state', state: 'leaving' },
      { type: 'ended', reason: 'leave_command', detail: 'chat' },
    ] as any);
    const r = await pumpMeetingOnce(MEETING, { client: f.client, utilityChat: summaryModel as any });
    expect(r.done).toBe(true);
    expect(meeting()).toMatchObject({ state: 'ended', endReason: 'leave_command', pumpLeaseUntil: null });
    expect(meeting().summaryPostedAt).toBeInstanceOf(Date);
    expect(mockSendQuestionRun).not.toHaveBeenCalled(); // a leave command is never a question
    const home = notes(homeChatId, 'meeting_summary');
    expect(home).toHaveLength(1);
    expect(home[0].content).toContain('**Meeting notes — Q3 planning**');
    expect(home[0].content).toContain('**TL;DR** Planned Q3.');
    expect(home[0].content).toContain('- [ ] Bo sends the deck — Bo');
    expect(home[0].content).toContain('Digby leave');
    expect(notes(MEETING_CHAT, 'meeting_summary')).toHaveLength(1);
    expect(notes(MEETING_CHAT, 'meeting_transcript')).toHaveLength(1); // the final checkpoint
    expect(meeting().actionItems).toEqual([{ text: 'Bo sends the deck', owner: 'Bo' }]);
    expect(mockEmailOwner).toHaveBeenCalledWith(expect.objectContaining({ to: 'alice@acme.test', subject: 'Meeting notes: Q3 planning' }));
    expect(mockDb.activity.map((a) => a.action)).toContain('agent.meeting_left');
    // finalize is once-only
    await pumpMeetingOnce(MEETING, { client: f.client, utilityChat: summaryModel as any });
    expect(notes(homeChatId, 'meeting_summary')).toHaveLength(1);
  });

  it('no summary into a GHOST home chat (the meeting chat still gets it)', async () => {
    seed({ state: 'joined', joinedAt: new Date() });
    mockDb.crossModelChat.find((c) => c.id === homeChatId)!.ghostMode = true;
    await pumpMeetingOnce(MEETING, { client: fakeClient([{ type: 'caption', speaker: 'A', text: 'hello all', startedAt: 1, endedAt: 2 }, { type: 'ended', reason: 'ended' }] as any).client, utilityChat: summaryModel as any });
    expect(notes(homeChatId)).toHaveLength(0);
    expect(notes(MEETING_CHAT, 'meeting_summary')).toHaveLength(1);
  });

  it('lobby timeout → failed, a one-line notice (no summary)', async () => {
    const f = fakeClient([{ type: 'state', state: 'lobby' }, { type: 'ended', reason: 'lobby_timeout' }] as any);
    const r = await pumpMeetingOnce(MEETING, { client: f.client, utilityChat: summaryModel as any });
    expect(r.done).toBe(true);
    expect(meeting()).toMatchObject({ state: 'failed', endReason: 'lobby_timeout', joinedAt: null });
    expect(notes(homeChatId, 'meeting_summary')).toHaveLength(0);
    expect(notes(homeChatId, 'meeting_notice')[0].content).toBe('I couldn\'t take notes in "Q3 planning": Nobody let me in from the lobby in time.');
    expect(summaryModel).not.toHaveBeenCalled();
    expect(mockDb.activity.map((a) => a.action)).not.toContain('agent.meeting_left');
  });

  it('a pass is applied once: a stale cursor commits nothing', async () => {
    seed({ state: 'joined', joinedAt: new Date() });
    const f = fakeClient([{ type: 'caption', speaker: 'A', text: 'one', startedAt: 1, endedAt: 2 }] as any);
    // Another pump moved the cursor while this one was reading.
    (f.client.events as jest.Mock).mockImplementationOnce(async () => {
      meeting().eventCursor = 1;
      return { ok: true, data: { state: 'joined', ended: false, endReason: null, selectorVersion: null, events: [{ type: 'caption', speaker: 'A', text: 'one', startedAt: 1, endedAt: 2, seq: 1, at: 1 }], nextSeq: 1, gap: false } };
    });
    await pumpMeetingOnce(MEETING, { client: f.client });
    expect(mockDb.meetingTranscriptLine).toHaveLength(0);
  });

  it('the browser service lost the session (404) → ended "lost" and finalized', async () => {
    seed({ state: 'joined', joinedAt: new Date() });
    const r = await pumpMeetingOnce(MEETING, { client: fakeClient([], { status: 404 }).client, utilityChat: summaryModel as any });
    expect(r.done).toBe(true);
    expect(meeting()).toMatchObject({ state: 'ended', endReason: 'lost' });
  });

  it('transient poll failures are retried, not fatal', async () => {
    seed({ state: 'joined', joinedAt: new Date() });
    const mem = newPumpMemory();
    const r = await pumpMeetingOnce(MEETING, { client: fakeClient([], { status: 502 }).client }, mem);
    expect(r.done).toBe(false);
    expect(mem.failures).toBe(1);
    expect(meeting().state).toBe('joined');
  });

  it('a checkpoint lands in the meeting chat every N lines, and the incremental pass every M', async () => {
    seed({ state: 'joined', joinedAt: new Date() });
    const evs = Array.from({ length: MEETING_LIMITS.extractEveryLines }, (_, i) => ({ type: 'caption', speaker: i % 2 ? 'Ana' : 'Bo', text: `line number ${i + 1}`, startedAt: i, endedAt: i }));
    await pumpMeetingOnce(MEETING, { client: fakeClient(evs as any).client, utilityChat: summaryModel as any });
    const cps = notes(MEETING_CHAT, 'meeting_transcript');
    expect(cps).toHaveLength(1);
    expect(cps[0].content).toContain('**Bo**: line number 1');
    expect(cps[0].metadata).toMatchObject({ fromSeq: 1, toSeq: MEETING_LIMITS.extractEveryLines });
    expect(meeting().checkpointThrough).toBe(MEETING_LIMITS.extractEveryLines);
    expect(meeting().extractedThrough).toBe(MEETING_LIMITS.extractEveryLines);
    expect(meeting().actionItems).toEqual([{ text: 'Bo sends the deck', owner: 'Bo', seq: null }]);
    expect(meeting().segmentNotes[0]).toMatchObject({ note: 'Talked about the deck.' });
  });

  it('audio fallback segments become diarized transcript lines', async () => {
    seed({ state: 'joined', joinedAt: new Date() });
    const transcribe = jest.fn(async () => [{ speaker: 'S1', text: 'hello from audio', offsetMs: 500 }, { speaker: null, text: 'second voice', offsetMs: 900 }]);
    await pumpMeetingOnce(MEETING, {
      client: fakeClient([{ type: 'notice', code: 'captions_unavailable' }, { type: 'notice', code: 'audio_capture_started' }, { type: 'audio', mime: 'audio/webm', dataBase64: Buffer.from('webm').toString('base64'), durationMs: 15000, startedAt: 10_000 }] as any).client,
      transcribe: transcribe as any,
    });
    expect(transcribe).toHaveBeenCalledWith(Buffer.from('webm'), 'audio/webm');
    expect(mockDb.meetingTranscriptLine.map((l) => [l.speaker, l.text, l.source, l.spokenAt.getTime()])).toEqual([
      ['Speaker 1', 'hello from audio', 'audio', 10_500],
      ['Unknown speaker', 'second voice', 'audio', 10_900],
    ]);
    expect(meeting().captionsSource).toBe('audio');
    expect(notes(MEETING_CHAT, 'meeting_notice')[0].content).toMatch(/transcribing the meeting audio/);
  });
});

describe('runPumpLoop (the lease)', () => {
  it('runs to the end holding the lease, then releases it', async () => {
    seed({ state: 'joined', joinedAt: new Date() });
    const f = fakeClient([{ type: 'ended', reason: 'ended' }] as any);
    expect(await runPumpLoop(MEETING, { deps: { client: f.client, utilityChat: summaryModel as any }, tickMs: 1, owner: 'box-a' })).toBe('done');
    expect(meeting().pumpLeaseUntil).toBeNull();
  });

  it('refuses while another process holds a live lease', async () => {
    seed({ state: 'joined', joinedAt: new Date(), pumpOwner: 'box-b', pumpLeaseUntil: new Date(Date.now() + 60_000) });
    expect(await runPumpLoop(MEETING, { deps: { client: fakeClient([]).client }, owner: 'box-a' })).toBe('not_claimed');
  });

  it('takes over a lapsed lease', async () => {
    seed({ state: 'joined', joinedAt: new Date(), pumpOwner: 'box-b', pumpLeaseUntil: new Date(Date.now() - 1000) });
    expect(await runPumpLoop(MEETING, { deps: { client: fakeClient([]).client }, owner: 'box-a', tickMs: 1, maxPasses: 2 })).toBe('stopped');
  });
});

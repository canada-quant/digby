/**
 * SUP-4 — how meetings show up in the SUP-2 activity feed, the transcript
 * checkpoint note, and transcript RETENTION.
 *
 * Pins:
 *  - the feed shows meeting lifecycle rows (sent / joined / left / settings)
 *    and the summary, but not the transcript checkpoints (a record, not a
 *    run's output);
 *  - the checkpoint note: times, speakers, chat lines marked;
 *  - retention deletes the transcript lines of meetings that ended before the
 *    cutoff and their checkpoint notes, keeps the meeting row, its summary and
 *    every other message, and does nothing with retention 0.
 */

import type { FakeDb } from '../named-agents/named-agents.testkit';
import type { MeetingsDb } from './meetings.testkit';

let mockAgentDb: FakeDb;
let mockMeetingsDb: MeetingsDb;
let mockUse: 'agents' | 'meetings' = 'agents';
jest.mock('../../../config/database', () => {
  const { makeFakePrisma } = jest.requireActual('../named-agents/named-agents.testkit');
  const { makeMeetingsPrisma } = jest.requireActual('./meetings.testkit');
  const a = makeFakePrisma(() => mockAgentDb);
  const m = makeMeetingsPrisma(() => mockMeetingsDb);
  return { __esModule: true, default: new Proxy({}, { get: (_t, k) => (mockUse === 'agents' ? a : m)[k as string] }) };
});
jest.mock('../../../utils/logger', () => ({ __esModule: true, default: { info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() } }));

import { emptyDb } from '../named-agents/named-agents.testkit';
import { buildActivityPage } from '../named-agents/named-agent-activity';
import { checkpointNote, runMeetingRetentionOnce } from './meeting-transcript';
import { ALICE, seedMeetingsDb } from './meetings.testkit';

const T = (min: number) => new Date(Date.UTC(2026, 10, 21, 9, min));

describe('the activity feed', () => {
  it('lists meeting lifecycle and the summary, not transcript checkpoints', async () => {
    mockUse = 'agents';
    mockAgentDb = emptyDb();
    mockAgentDb.user.push({ id: ALICE, role: 'USER', isChild: false, isActive: true, deletedAt: null });
    mockAgentDb.namedAgent.push({ id: 'agA', ownerId: ALICE, name: 'Note taker', emoji: '📝', color: 'teal', archivedAt: null, homeChatId: 'home' });
    mockAgentDb.crossModelChat.push({ id: 'home', userId: ALICE, namedAgentId: 'agA' }, { id: 'mtg', userId: ALICE, namedAgentId: 'agA' });
    mockAgentDb.crossModelMessage.push(
      { id: 'm1', chatId: 'mtg', role: 'assistant', content: '_Transcript 09:01–09:03 UTC_\n\n**Bo**: hi', metadata: { kind: 'meeting_transcript', meetingId: 'x' }, createdAt: T(3) },
      { id: 'm2', chatId: 'home', role: 'assistant', content: '**Meeting notes — Q3**', metadata: { kind: 'meeting_summary', meetingId: 'x' }, createdAt: T(9) },
    );
    for (const [i, action] of ['agent.meeting_started', 'agent.meeting_joined', 'agent.meeting_left', 'agent.meeting_settings'].entries()) {
      mockAgentDb.activity.push({ id: `act${i}`, userId: ALICE, action, resource: 'named_agents', metadata: { agentId: 'agA', meetingId: 'x' }, createdAt: T(i + 1) });
    }
    const page = await buildActivityPage(
      { ownerId: ALICE, agents: [{ id: 'agA', name: 'Note taker', emoji: '📝', color: 'teal' }], chatToAgent: new Map([['home', 'agA'], ['mtg', 'agA']]) },
      { now: T(30) },
    );
    expect(page.items.map((i) => i.title)).toEqual(['Finished', 'Meeting settings changed', 'Left a meeting', 'Joined a meeting', 'Sent to a meeting']);
    expect(page.items.some((i) => i.id === 'msg:m1')).toBe(false);
  });
});

describe('checkpointNote', () => {
  it('renders a time range, speakers and chat lines', () => {
    const note = checkpointNote([
      { seq: 1, speaker: 'Ana', text: 'Morning', source: 'captions', spokenAt: new Date('2026-11-20T15:01:00Z') },
      { seq: 2, speaker: 'Bo_1', text: 'link\nin chat', source: 'chat', spokenAt: new Date('2026-11-20T15:03:00Z') },
    ]);
    expect(note).toBe('_Transcript 15:01–15:03 UTC_\n\n**Ana**: Morning\n**Bo\\_1** (chat): link in chat');
    expect(checkpointNote([])).toBe('');
  });
});

describe('transcript retention', () => {
  beforeEach(() => {
    mockUse = 'meetings';
    const s = seedMeetingsDb();
    mockMeetingsDb = s.db;
    const now = new Date('2026-11-20T00:00:00Z');
    mockMeetingsDb.meeting.push(
      { id: 'old', ownerId: ALICE, agentId: s.agentId, chatId: 'oldchat', endedAt: new Date(now.getTime() - 100 * 86_400_000), transcriptLineCount: 2, summary: '**Meeting notes**' },
      { id: 'recent', ownerId: ALICE, agentId: s.agentId, chatId: 'newchat', endedAt: new Date(now.getTime() - 10 * 86_400_000), transcriptLineCount: 1, summary: null },
      { id: 'live', ownerId: ALICE, agentId: s.agentId, chatId: 'livechat', endedAt: null, transcriptLineCount: 1 },
    );
    mockMeetingsDb.meetingTranscriptLine.push(
      { id: 'l1', meetingId: 'old', seq: 1, speaker: 'A', text: 'x', source: 'captions', spokenAt: now },
      { id: 'l2', meetingId: 'old', seq: 2, speaker: 'A', text: 'y', source: 'captions', spokenAt: now },
      { id: 'l3', meetingId: 'recent', seq: 1, speaker: 'A', text: 'z', source: 'captions', spokenAt: now },
      { id: 'l4', meetingId: 'live', seq: 1, speaker: 'A', text: 'w', source: 'captions', spokenAt: now },
    );
    mockMeetingsDb.crossModelMessage.push(
      { id: 'n1', chatId: 'oldchat', role: 'assistant', content: 'transcript', metadata: { kind: 'meeting_transcript' } },
      { id: 'n2', chatId: 'oldchat', role: 'assistant', content: 'summary', metadata: { kind: 'meeting_summary' } },
      { id: 'n3', chatId: 'newchat', role: 'assistant', content: 'transcript', metadata: { kind: 'meeting_transcript' } },
    );
  });

  it('removes old transcripts and their checkpoint notes; keeps summaries, recent and live meetings', async () => {
    const r = await runMeetingRetentionOnce(new Date('2026-11-20T00:00:00Z'), { days: 90 });
    expect(r).toEqual({ lines: 2, notes: 1 });
    expect(mockMeetingsDb.meetingTranscriptLine.map((l) => l.id)).toEqual(['l3', 'l4']);
    expect(mockMeetingsDb.crossModelMessage.map((m) => m.id)).toEqual(['n2', 'n3']);
    expect(mockMeetingsDb.meeting.find((m) => m.id === 'old')).toMatchObject({ summary: '**Meeting notes**', transcriptLineCount: 0 });
  });

  it('retention 0 keeps everything', async () => {
    expect(await runMeetingRetentionOnce(new Date('2026-11-20T00:00:00Z'), { days: 0 })).toEqual({ lines: 0, notes: 0 });
    expect(mockMeetingsDb.meetingTranscriptLine).toHaveLength(4);
  });
});

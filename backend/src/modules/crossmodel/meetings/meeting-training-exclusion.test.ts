/**
 * SUP-4 × ENG-17 — meeting content never enters a training export.
 *
 * A meeting chat carries what OTHER people in the call said (they never
 * consented), so the trajectory loader excludes every run in a meeting chat
 * (reason 'meeting'; a failed lookup excludes too), never treats a meetings
 * note (transcript checkpoint, summary, notice) as a model answer, and drops
 * those notes from the history of a later run in the agent's home chat.
 */

import { ConsentCache, isChatAnswerRow, isMeetingNote, loadRunSource } from '../training/trajectory-loader';
import { DEFAULT_TRAINING_CONFIG } from '../training/trajectory-settings';

const OWNER = 'a11ce000-0000-4000-8000-000000000001';
const T = (min: number) => new Date(Date.UTC(2026, 10, 21, 9, min));

function client(opts: { meetingChats: string[]; meetingLookupFails?: boolean }) {
  const messages = [
    { id: 'h1', chatId: 'home', role: 'assistant', content: '**Meeting notes — Q3**', parts: null, metadata: { kind: 'meeting_summary', meetingId: 'm1' }, createdAt: T(1), updatedAt: T(1) },
    { id: 'h2', chatId: 'home', role: 'user', content: 'Draft the follow-up email', parts: null, metadata: { origin: 'user' }, createdAt: T(5), updatedAt: T(5) },
    { id: 'h3', chatId: 'home', role: 'assistant', content: 'Here is a draft.', parts: null, metadata: { engine: 'agent' }, createdAt: T(6), updatedAt: T(6) },
    { id: 'h0', chatId: 'home', role: 'user', content: 'earlier', parts: null, metadata: {}, createdAt: T(0), updatedAt: T(0) },
    { id: 'q1', chatId: 'mtg', role: 'user', content: '[MEETING ref=…] what did Bo say?', parts: null, metadata: { origin: 'webhook' }, createdAt: T(10), updatedAt: T(10) },
    { id: 'a1', chatId: 'mtg', role: 'assistant', content: 'Bo said Friday.', parts: null, metadata: { engine: 'agent' }, createdAt: T(11), updatedAt: T(11) },
  ];
  const byWhere = (w: any) => messages.filter((m) => (!w.chatId || m.chatId === w.chatId)
    && (!w.role || (typeof w.role === 'string' ? m.role === w.role : w.role.in.includes(m.role)))
    && (!w.createdAt || ((!w.createdAt.lt || m.createdAt < w.createdAt.lt) && (!w.createdAt.lte || m.createdAt <= w.createdAt.lte) && (!w.createdAt.gt || m.createdAt > w.createdAt.gt))));
  const sortBy = (rows: any[], o: any) => [...rows].sort((a, b) => (o?.createdAt === 'desc' ? b.createdAt - a.createdAt : a.createdAt - b.createdAt));
  return {
    crossModelMessage: {
      findUnique: async ({ where }: any) => messages.find((m) => m.id === where.id) ?? null,
      findFirst: async ({ where, orderBy }: any) => sortBy(byWhere(where), orderBy)[0] ?? null,
      findMany: async ({ where, orderBy, take }: any) => sortBy(byWhere(where), orderBy).slice(0, take ?? 1000),
    },
    crossModelChat: { findUnique: async ({ where }: any) => ({ id: where.id, userId: OWNER, ghostMode: false, isSupervisor: false, isProjectSupervisor: false, systemPrompt: null, project: null, codingState: null }) },
    user: {
      count: async () => 1,
      findUnique: async () => ({ id: OWNER, isChild: false, deletedAt: null, isActive: true }),
    },
    loopMetric: { count: async () => 0, findMany: async () => [] },
    runToolReceipt: { findMany: async () => [] },
    messageFeedback: { findMany: async () => [] },
    pendingConfirmation: { findMany: async () => [] },
    meeting: {
      count: async ({ where }: any) => {
        if (opts.meetingLookupFails) throw new Error('db down');
        return opts.meetingChats.includes(where.chatId) ? 1 : 0;
      },
    },
  };
}

const cfg = { ...DEFAULT_TRAINING_CONFIG, enabled: true, historyTurns: 5 };
const consentFor = (c: any) => new ConsentCache(c, cfg, async () => null);

describe('training export × meetings', () => {
  it('a run in a meeting chat is excluded (reason "meeting")', async () => {
    const c = client({ meetingChats: ['mtg'] });
    expect(await loadRunSource(c, { kind: 'chat', id: 'a1' }, cfg, consentFor(c))).toEqual({ excluded: 'meeting' });
  });

  it('a failed meeting lookup excludes (fail closed)', async () => {
    const c = client({ meetingChats: [], meetingLookupFails: true });
    expect(await loadRunSource(c, { kind: 'chat', id: 'h3' }, cfg, consentFor(c))).toEqual({ excluded: 'meeting' });
  });

  it('a home-chat run is exported without the meeting summary in its history', async () => {
    const c = client({ meetingChats: ['mtg'] });
    const r = await loadRunSource(c, { kind: 'chat', id: 'h3' }, cfg, consentFor(c)) as any;
    expect(r.source).toBeDefined();
    expect(r.source.history.map((m: any) => m.id)).toEqual(['h0']);
    expect(JSON.stringify(r.source)).not.toContain('Meeting notes');
  });

  it('meeting notes are never candidates for a chat answer', () => {
    for (const kind of ['meeting_transcript', 'meeting_summary', 'meeting_notice', 'meeting_answer']) {
      expect(isMeetingNote({ kind })).toBe(true);
      expect(isChatAnswerRow({ kind, engine: 'agent' })).toBe(false);
    }
    expect(isMeetingNote({ kind: 'control_note' })).toBe(false);
    expect(isChatAnswerRow({ engine: 'agent' })).toBe(true);
  });
});

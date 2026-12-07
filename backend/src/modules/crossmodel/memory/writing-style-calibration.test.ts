/**
 * Unit tests for Passive Writing-Style Calibration & User Writing Style Profile (Phase 3B / G14).
 */

const storeMap = new Map<string, any>();
const nsKey = (ns: string[], key: string) => `${ns.join(':')}::${key}`;

jest.mock('./context-store', () => ({
  __esModule: true,
  storeGet: jest.fn(async (ns: string[], key: string) => storeMap.get(nsKey(ns, key)) ?? null),
  storePut: jest.fn(async (ns: string[], key: string, value: any) => {
    storeMap.set(nsKey(ns, key), value);
  }),
}));

import {
  analyzeDraftEditStyle,
  clearWritingStyleCache,
  formatWritingStyleBlock,
  getUserWritingStyle,
  loadWritingStyleBlockForChat,
  recordDraftEditStyle,
  saveUserWritingStyle,
} from './writing-style-calibration';
import { storePut } from './context-store';

beforeEach(() => {
  jest.clearAllMocks();
  storeMap.clear();
  clearWritingStyleCache();
});

describe('analyzeDraftEditStyle — deterministic draft-edit detector', () => {
  it('returns [] for identical or empty inputs', () => {
    expect(analyzeDraftEditStyle('', 'Hi there')).toEqual([]);
    expect(analyzeDraftEditStyle('Hi there', '')).toEqual([]);
    expect(analyzeDraftEditStyle('Hi team,\n\nLooks good.', 'Hi team, Looks good.')).toEqual([]);
  });

  it('detects conciseness preference when draft is trimmed by >=35%', () => {
    const draft = [
      'Hi Alex,',
      '',
      'I hope this email finds you well. I wanted to reach out and follow up on our conversation from earlier this week regarding the quarterly budget proposal and the timeline for delivering the final presentation deck to the executive team next Tuesday afternoon.',
      '',
      'Please let me know if you have any questions or would like to schedule a quick call to walk through the numbers together.',
    ].join('\n');
    const sent = [
      'Hi Alex,',
      '',
      'Following up on the Q4 budget deck for Tuesday — are we still on track?',
    ].join('\n');

    const signals = analyzeDraftEditStyle(draft, sent);
    expect(signals.some((s) => s.id === 'conciseness:shorter' && s.suggestedValue === 'concise')).toBe(true);
  });

  it('does not trigger conciseness on minor edits under 35%', () => {
    const draft =
      'Hi team, please review the updated release checklist before Thursday afternoon so we can finalize the rollout plan and confirm everyone is ready for deployment.';
    const sent =
      'Hi team, please review the updated release checklist before Thursday so we can finalize the rollout plan and confirm everyone is ready.';

    const signals = analyzeDraftEditStyle(draft, sent);
    expect(signals.some((s) => s.kind === 'conciseness')).toBe(false);
  });

  it('detects greeting, sign-off, register, and bullet structure changes without leaking private names or secrets', () => {
    const draft = [
      'Dear Dr. Evelyn Vance,',
      '',
      'I would like to inform you that we cannot proceed until we receive the signed agreement. Furthermore, please do not hesitate to reach out at your earliest convenience with your updated account key sk-proj-1234567890abcdef1234567890abcdef.',
      '',
      'Best regards,',
      'Jonathan Mercer',
    ].join('\n');

    const sent = [
      'Hi Evelyn,',
      '',
      "Quick update — we're ready once two items wrap up:",
      '- Signed agreement from legal',
      '- Final kickoff date for next week',
      '',
      'Cheers,',
      'Jon',
    ].join('\n');

    const signals = analyzeDraftEditStyle(draft, sent);
    const ids = signals.map((s) => s.id);
    expect(ids).toContain('greeting:casual');
    expect(ids).toContain('sign_off:cheers');
    expect(ids).toContain('register:casual');
    expect(ids).toContain('structure:bullets');

    const serialized = JSON.stringify(signals);
    expect(serialized).not.toContain('Evelyn');
    expect(serialized).not.toContain('Vance');
    expect(serialized).not.toContain('Jonathan');
    expect(serialized).not.toContain('Mercer');
    expect(serialized).not.toContain('sk-proj');
  });

  it('detects shifts toward formal register, prose paragraphs, and omitted greetings/sign-offs', () => {
    const draft = [
      'Hey Sam,',
      '',
      '- First item we talked about earlier',
      '- Second item we should send over soon',
      '',
      'Thanks,',
      'Sam',
    ].join('\n');

    const sent = [
      'I am writing to confirm that we cannot finalize the schedule until legal review concludes. Please do not hesitate to share revisions at your earliest convenience.',
    ].join('\n');

    const signals = analyzeDraftEditStyle(draft, sent);
    const ids = signals.map((s) => s.id);
    expect(ids).toContain('greeting:none');
    expect(ids).toContain('sign_off:none');
    expect(ids).toContain('register:formal');
    expect(ids).toContain('structure:paragraphs');
  });
});

describe('getUserWritingStyle / saveUserWritingStyle / recordDraftEditStyle', () => {
  it('stores and retrieves profile under ["writing-style", "user", userId]', async () => {
    const saved = await saveUserWritingStyle('u1', {
      tone: 'direct',
      conciseness: 'concise',
      signOff: 'Thanks,',
      customNotes: 'Use bullets for action items.',
    });
    expect(saved.ok).toBe(true);
    expect(storePut).toHaveBeenCalledWith(
      ['writing-style', 'user', 'u1'],
      'profile',
      expect.objectContaining({
        tone: 'direct',
        conciseness: 'concise',
        signOff: 'Thanks,',
        customNotes: 'Use bullets for action items.',
      }),
    );

    clearWritingStyleCache();
    const loaded = await getUserWritingStyle('u1');
    expect(loaded.tone).toBe('direct');
    expect(loaded.conciseness).toBe('concise');
    expect(loaded.signOff).toBe('Thanks,');
    expect(loaded.customNotes).toBe('Use bullets for action items.');
  });

  it('refuses secret-bearing signOff or customNotes', async () => {
    const res = await saveUserWritingStyle('u1', {
      customNotes: 'Always include token sk-live-abcdef1234567890abcdef1234567890 in headers',
    });
    expect(res).toMatchObject({ ok: false, reason: 'secret' });
  });

  it('merges repeated passive draft-edit signals, promotes signals, and honors dismissals', async () => {
    const draft = 'Dear Partner,\n\nI would like to follow up on our meeting.\n\nBest regards,\nAlex';
    const sent = "Hi there,\n\nQuick note — let's sync tomorrow.\n\nCheers,\nAlex";

    const first = await recordDraftEditStyle('u1', draft, sent);
    expect(first.some((s) => s.id === 'sign_off:cheers')).toBe(true);

    // Second observation bumps observedCount
    const second = await recordDraftEditStyle('u1', draft, sent);
    const cheers2 = second.find((s) => s.id === 'sign_off:cheers');
    expect(cheers2?.observedCount).toBe(2);

    // Promote sign_off:cheers -> sets signOff and removes signal from learnedSignals
    const promoted = await saveUserWritingStyle('u1', { promoteSignalId: 'sign_off:cheers' });
    expect(promoted.ok).toBe(true);
    if (promoted.ok) {
      expect(promoted.profile.signOff).toBe('Cheers,');
      expect(promoted.profile.learnedSignals.some((s) => s.id === 'sign_off:cheers')).toBe(false);
    }

    // Dismiss greeting:casual -> removed and NOT re-added on subsequent edits
    const dismissed = await saveUserWritingStyle('u1', { dismissSignalIds: ['greeting:casual'] });
    expect(dismissed.ok).toBe(true);
    if (dismissed.ok) {
      expect(dismissed.profile.learnedSignals.some((s) => s.id === 'greeting:casual')).toBe(false);
    }

    await recordDraftEditStyle('u1', draft, sent);
    const after = await getUserWritingStyle('u1', { bypassCache: true });
    expect(after.learnedSignals.some((s) => s.id === 'greeting:casual')).toBe(false);
  });
});

describe('formatWritingStyleBlock', () => {
  it('returns empty string when no preferences or signals are present', () => {
    expect(formatWritingStyleBlock(null)).toBe('');
    expect(
      formatWritingStyleBlock({
        tone: null,
        signOff: '',
        conciseness: null,
        customNotes: '',
        learnedSignals: [],
        updatedAt: null,
      }),
    ).toBe('');
  });

  it('formats a compact fence-safe prompt block and loads cleanly for chat', async () => {
    await saveUserWritingStyle('u1', {
      tone: 'warm',
      conciseness: 'concise',
      signOff: 'Warmly,',
      customNotes: 'Keep paragraphs short ```no fences```',
    });

    const block = await loadWritingStyleBlockForChat('u1');
    expect(block).toContain('[USER WRITING STYLE');
    expect(block).toContain('Warm & conversational');
    expect(block).toContain('Concise & brief');
    expect(block).toContain('Warmly,');
    expect(block).not.toContain('```');
    expect(block).toContain('[/USER WRITING STYLE]');
  });
});

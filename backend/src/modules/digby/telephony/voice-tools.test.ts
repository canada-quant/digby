/**
 * Phase 5B — Tool-Capable Phone Voice Agent tests (voice-tools.ts, media-server.ts, outbound.ts).
 *
 * Pins:
 *  - Security default: `TELEPHONY_OWNER_VOICE_TOOLS` is OFF by default so spoofable
 *    caller ID cannot reach any account tools out of the box.
 *  - Mode A (Opt-in Owner Inbound Call, `TELEPHONY_OWNER_VOICE_TOOLS=calendar_notes`):
 *    * Strict 3-tool read-only allowlist (`calendar_list_events`, `calendar_free_busy`,
 *      `list_notes`) — `gmail_search`, `memory_search`, and all write tools are denied.
 *    * `defaultVoiceReadExecutors()` exercises all 3 real executors including child-account
 *      refusal via live user lookup.
 *    * Hard 2500ms tool timeout cap + dedicated outer `HARD_TIMEOUT_MS.toolTurn` budget.
 *    * Retrieved tool output is neutralised and framed as `<untrusted_lookup_data>`, with
 *      secrets, card numbers, OTPs, and passwords scrubbed.
 *    * Write requests NEVER execute on-call — honest spoken replies match the actual
 *      outcome (`card`, `note`, `failed`, `capped`) in both `en-CA` and `fr-CA`, with
 *      a 3-per-call cap matching VoiceSession.
 *  - Media server wiring & canonical `/api/digby/telephony/media/*` prefix (`MEDIA_PATH_RE`).
 *  - Mode B (Outbound Concierge Call Scaffolding):
 *    * Explicit owner approval required, machine-triggered rejected, mandatory opening
 *      AI-identity + owner-name disclosure enforced, <= 180s max duration, CRTC quiet
 *      hours, zero sensitive data, and fail-closed without telephony env.
 */

import type { TelDb } from './telephony.testkit';

let mockDb: TelDb;
jest.mock('../../../config/database', () => {
  const { makeTelPrisma } = jest.requireActual('./telephony.testkit');
  return { __esModule: true, default: makeTelPrisma(() => mockDb) };
});
jest.mock('../../../utils/logger', () => ({
  __esModule: true,
  default: { info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() },
}));
jest.mock('../../../config/redis', () => ({
  __esModule: true,
  default: { set: jest.fn(async () => 'OK') },
}));

const mockGoogle = {
  getCalendarEvents: jest.fn(async () => '2pm Dentist'),
  getCalendarFreeBusy: jest.fn(async () => 'Free 10:00–12:00'),
};
jest.mock('../google/google-mcp', () => ({ __esModule: true, ...mockGoogle }));

const mockNotes = {
  listNotes: jest.fn(async () => ({
    notes: [{ title: 'Groceries', excerpt: 'Oat milk and apples' }],
  })),
};
jest.mock('../notes/notes.service', () => ({ __esModule: true, ...mockNotes }));

const mockFlagOwnerQuestion = jest.fn(async (..._args: unknown[]) => ({ kind: 'created', question: { id: 'q-real-1' } }));
jest.mock('../platform/owner-questions', () => ({
  __esModule: true,
  flagOwnerQuestion: (...a: unknown[]) => mockFlagOwnerQuestion(...a),
}));

import { callTokenSecret, mintCallToken } from './call-token';
import { MEDIA_PATH_RE, bridgeMediaSocket, type MediaSocket } from './media-server';
import { buildWav, encodeMulaw } from './mulaw';
import { __setReplayStoreForTests } from './signatures';
import {
  TELEPHONY_OWNER_VOICE_TOOLS_SETTING,
  parseOwnerVoiceToolsMode,
  telephonyConfig,
} from './telephony-config';
import { HARD_TIMEOUT_MS, LATENCY_BUDGET_MS } from './telephony-limits';
import { __setTelephonyOpsForTests } from './telephony-ops';
import { agentLineKey, loadOwnerVoiceToolsSetting } from './telephony.service';
import {
  AGENT,
  ALICE,
  ALICE_PHONE,
  FRIEND,
  HOME,
  NUM_AGENT_ID,
  WEEKDAY_AFTERNOON,
  WEEKDAY_NIGHT,
  fakeOps,
  fakeProvider,
  seedTelDb,
  twilioEnv,
  type OpsLog,
} from './telephony.testkit';
import { voiceSystemPrompt, type VoiceTurnContext } from './voice-agent';
import {
  authorizeConciergeCallPlan,
  buildConciergeCallPlan,
  canUseVoiceReadTools,
  CONCIERGE_CALL_MAX_DURATION_SEC,
  defaultVoiceReadExecutors,
  executeVoiceReadTool,
  isAllowedVoiceReadTool,
  queueVoiceFollowUpAction,
  runOwnerVoiceTurn,
  sanitizeVoiceToolOutput,
  TELEPHONY_OWNER_READ_TOOLS,
  validateConciergeCallRequest,
  VOICE_FOLLOW_UP_OUTCOME_SPOKEN,
  VOICE_TOOL_TIMEOUT_MS,
} from './voice-tools';

const savedEnv = { ...process.env };
let log: OpsLog;

beforeEach(() => {
  jest.clearAllMocks();
  process.env = { ...savedEnv, ...twilioEnv() };
  delete process.env.DIGBY_AIRGAP;
  delete process.env.TELEPHONY_OWNER_VOICE_TOOLS;
  mockDb = seedTelDb();
  const f = fakeOps(() => mockDb);
  log = f.log;
  __setTelephonyOpsForTests(f.ops);
});

afterAll(() => {
  process.env = savedEnv;
  __setTelephonyOpsForTests(null);
});

const ownerTurnCtx: VoiceTurnContext = {
  agentName: 'Ana',
  ownerFirstName: 'Alice',
  callerKind: 'owner',
  instructions: 'Help Alice with her day.',
  memory: ['- prefers morning meetings'],
  language: 'en-CA',
};

describe('Telephony media prefix & opt-in config gate', () => {
  it('MEDIA_PATH_RE matches canonical /api/digby/telephony/media/* and rejects non-canonical prefixes', () => {
    expect(MEDIA_PATH_RE.test('/api/digby/telephony/media/twilio')).toBe(true);
    expect(MEDIA_PATH_RE.test('/api/digby/telephony/media/telnyx?token=abc')).toBe(true);
    expect(MEDIA_PATH_RE.test('/api/legacy/telephony/media/twilio')).toBe(false);
    expect(MEDIA_PATH_RE.test('/api/other/telephony/media/telnyx')).toBe(false);
  });

  it('parseOwnerVoiceToolsMode and DB SystemSetting default OFF and enable only on calendar_notes', async () => {
    expect(parseOwnerVoiceToolsMode(undefined)).toBe('off');
    expect(parseOwnerVoiceToolsMode('off')).toBe('off');
    expect(parseOwnerVoiceToolsMode('true')).toBe('off');
    expect(parseOwnerVoiceToolsMode('calendar_notes')).toBe('calendar_notes');
    expect(parseOwnerVoiceToolsMode(' CALENDAR_NOTES ')).toBe('calendar_notes');
    expect(await loadOwnerVoiceToolsSetting()).toBe('off');
    mockDb.systemSetting.push({ key: TELEPHONY_OWNER_VOICE_TOOLS_SETTING, value: 'calendar_notes' });
    expect(await loadOwnerVoiceToolsSetting()).toBe('calendar_notes');
  });

  it('exposes dedicated outer tool-turn timeouts and budgets exceeding 2×model + tool cap', () => {
    expect(HARD_TIMEOUT_MS.toolTurn).toBeGreaterThanOrEqual(HARD_TIMEOUT_MS.model * 2 + VOICE_TOOL_TIMEOUT_MS);
    expect(LATENCY_BUDGET_MS.toolTurnModel).toBeGreaterThan(LATENCY_BUDGET_MS.model);
    expect(LATENCY_BUDGET_MS.toolTurnTotal).toBeGreaterThan(LATENCY_BUDGET_MS.total);
  });
});

describe('Phase 5B Mode A — opt-in bounded owner read-only voice tools', () => {
  it('allows ONLY calendar & notes read tools (denies gmail_search, memory_search, and all writes)', () => {
    expect([...TELEPHONY_OWNER_READ_TOOLS]).toEqual([
      'calendar_list_events',
      'calendar_free_busy',
      'list_notes',
    ]);
    expect(VOICE_TOOL_TIMEOUT_MS).toBe(2_500);
    for (const tool of TELEPHONY_OWNER_READ_TOOLS) {
      expect(isAllowedVoiceReadTool(tool)).toBe(true);
    }
    for (const blockedTool of [
      'gmail_search',
      'memory_search',
      'gmail_send_email',
      'calendar_create_event',
      'send_sms',
      'place_phone_call',
      'delete_note',
      'create_note',
      'commerce_checkout',
    ]) {
      expect(isAllowedVoiceReadTool(blockedTool)).toBe(false);
    }
  });

  it('strictly gates read-only tools behind owner caller kind + explicit operator opt-in', async () => {
    expect(canUseVoiceReadTools('owner', true)).toBe(true);
    expect(canUseVoiceReadTools('owner', false)).toBe(false);
    expect(canUseVoiceReadTools('allowed', true)).toBe(false);
    expect(canUseVoiceReadTools('recipient', true)).toBe(false);
    expect(canUseVoiceReadTools('unknown', true)).toBe(false);

    const spy = jest.fn(async () => 'Secret owner schedule: board meeting 2pm');
    for (const bad of [
      { ownerId: ALICE, callerKind: 'unknown' as const, ownerToolsOptedIn: false },
      { ownerId: ALICE, callerKind: 'allowed' as const, ownerToolsOptedIn: false },
      { ownerId: ALICE, callerKind: 'allowed' as const, ownerToolsOptedIn: true },
      { ownerId: ALICE, callerKind: 'recipient' as const, ownerToolsOptedIn: true },
      { ownerId: ALICE, callerKind: 'owner' as const, ownerToolsOptedIn: false },
    ]) {
      const res = await executeVoiceReadTool(bad, { name: 'calendar_list_events', args: { daysAhead: 1 } }, { executors: { calendar_list_events: spy } });
      expect(res.ok).toBe(false);
      expect(res.denied).toBe('owner_tools_not_enabled');
      expect(res.output).toBeUndefined();
    }
    expect(spy).not.toHaveBeenCalled();
  });

  it('defaultVoiceReadExecutors executes all 3 real calendar/notes executors and refuses child accounts on list_notes', async () => {
    const execs = defaultVoiceReadExecutors();

    const evOut = await execs.calendar_list_events(ALICE, { daysAhead: 2, maxResults: 3 });
    expect(evOut).toBe('2pm Dentist');
    expect(mockGoogle.getCalendarEvents).toHaveBeenCalledWith(ALICE, undefined, expect.any(String), 3);

    const fbOut = await execs.calendar_free_busy(ALICE, { timeMin: '2026-12-28T09:00:00Z', timeMax: '2026-12-28T17:00:00Z' });
    expect(fbOut).toBe('Free 10:00–12:00');
    expect(mockGoogle.getCalendarFreeBusy).toHaveBeenCalledWith(ALICE, '2026-12-28T09:00:00Z', '2026-12-28T17:00:00Z', undefined, undefined);

    const notesOut = await execs.list_notes(ALICE, { query: 'milk', limit: 4 });
    expect(notesOut).toContain('Groceries: Oat milk and apples');
    expect(mockNotes.listNotes).toHaveBeenCalledWith({ id: ALICE, isChild: false }, { q: 'milk', limit: 4 });

    // Child account must be refused without calling notes.listNotes
    mockNotes.listNotes.mockClear();
    mockDb.user.push({ id: 'kid-1', firstName: 'Kid', isChild: true, isActive: true, deletedAt: null } as any);
    const kidOut = await execs.list_notes('kid-1', { query: 'milk' });
    expect(kidOut).toMatch(/unavailable/i);
    expect(mockNotes.listNotes).not.toHaveBeenCalled();
  });

  it('scrubs tokens, card numbers, OTPs, and passwords from tool output and rejects disallowed tools', async () => {
    const syntheticSecret = ['sk', 'live', 'x'.repeat(24)].join('_');
    const executors = {
      calendar_list_events: jest.fn(async () => `2pm Dentist; token ${syntheticSecret}; OTP is 482910; password: hunter2`),
      calendar_free_busy: jest.fn(async () => 'Free 10:00–12:00'),
      list_notes: jest.fn(async () => 'Groceries: oat milk, apples'),
    };

    for (const tool of TELEPHONY_OWNER_READ_TOOLS) {
      const res = await executeVoiceReadTool(
        { ownerId: ALICE, callerKind: 'owner', ownerToolsOptedIn: true },
        { name: tool, args: { query: 'test' } },
        { executors },
      );
      expect(res.ok).toBe(true);
      expect(res.output).not.toContain(syntheticSecret);
      expect(res.output).not.toContain('482910');
      expect(res.output).not.toContain('hunter2');
    }

    for (const denied of ['gmail_search', 'memory_search', 'gmail_send_email']) {
      const r = await executeVoiceReadTool(
        { ownerId: ALICE, callerKind: 'owner', ownerToolsOptedIn: true },
        { name: denied, args: { query: 'secret' } },
        { executors },
      );
      expect(r.ok).toBe(false);
      expect(r.denied).toBe('tool_not_read_only');
    }
    expect(sanitizeVoiceToolOutput('Card 4242 4242 4242 4242 Bearer abcdef1234567890xyz verification code: 913842')).toBe(
      'Card [redacted] [redacted] [redacted]',
    );
  });

  it('enforces the hard 2500ms timeout cap so slow lookups fail cleanly', async () => {
    jest.useFakeTimers();
    try {
      const hanging = jest.fn(() => new Promise<string>(() => { /* never resolves */ }));
      const pending = executeVoiceReadTool(
        { ownerId: ALICE, callerKind: 'owner', ownerToolsOptedIn: true },
        { name: 'calendar_list_events', args: { daysAhead: 1 } },
        { timeoutMs: 10_000, executors: { calendar_list_events: hanging } },
      );
      jest.advanceTimersByTime(VOICE_TOOL_TIMEOUT_MS + 10);
      const res = await pending;
      expect(res.ok).toBe(false);
      expect(res.timedOut).toBe(true);
      expect(res.error).toMatch(/timed out/i);
    } finally {
      jest.useRealTimers();
    }
  });

  it('runOwnerVoiceTurn executes one bounded lookup, frames output as <untrusted_lookup_data>, and handles timeout gracefully', async () => {
    const calendarSpy = jest.fn(async () => '10:00 AM Product review; 2:00 PM Dentist');
    let calls = 0;
    const model = jest.fn(async (msgs) => {
      calls += 1;
      if (calls === 1) {
        expect(msgs[0].content).toContain('calendar_list_events');
        expect(msgs[0].content).not.toContain('gmail_search');
        expect(msgs[0].content).not.toContain('memory_search');
        expect(msgs[0].content).toContain('Caller ID can be spoofed');
        return JSON.stringify({ read_tool: { name: 'calendar_list_events', args: { daysAhead: 1 } }, say: '' });
      }
      const last = msgs.at(-1)!.content;
      expect(last).toContain('<untrusted_lookup_data>');
      expect(last).toContain('Product review');
      return JSON.stringify({ say: 'You have a product review at 10 AM and a dentist appointment at 2 PM.', pass_to_owner: null, end_call: false });
    });

    const out = await runOwnerVoiceTurn(
      ownerTurnCtx,
      [{ speaker: 'caller', text: 'What is on my calendar today?' }],
      model,
      { ownerId: ALICE, ownerToolsOptedIn: true, chatId: HOME, executors: { calendar_list_events: calendarSpy } },
    );

    expect(calendarSpy).toHaveBeenCalledTimes(1);
    expect(out.toolUsed).toBe('calendar_list_events');
    expect(out.say).toBe('You have a product review at 10 AM and a dentist appointment at 2 PM.');
    expect(log.inbox).toHaveLength(0);

    // Mixed ask (read_tool + write_request): runs lookup AND stages the write approval card without dropping it,
    // ignores any second-round read_tool in the follow-up reply, and labels post-lookup pass_to_owner honestly.
    const mixedCalSpy = jest.fn(async () => 'Free at 3:00 PM');
    const mixedNotesSpy = jest.fn(async () => 'Should never run');
    let mCalls = 0;
    const mixedModel = jest.fn(async () => {
      mCalls += 1;
      if (mCalls === 1) {
        return JSON.stringify({
          read_tool: { name: 'calendar_free_busy', args: {} },
          write_request: 'Book a 3 PM meeting with Bob',
          say: '',
        });
      }
      // Second round tries another read_tool (must be ignored!) and returns pass_to_owner
      return JSON.stringify({
        read_tool: { name: 'list_notes', args: {} },
        say: 'You are free at 3 PM.',
        pass_to_owner: 'Confirm 3 PM slot with Bob',
        end_call: false,
      });
    });
    const mixedCounter = { count: 0 };
    const mixedOut = await runOwnerVoiceTurn(
      ownerTurnCtx,
      [{ speaker: 'caller', text: 'Am I free at 3 PM, and if so book Bob?' }],
      mixedModel,
      {
        ownerId: ALICE,
        ownerToolsOptedIn: true,
        chatId: HOME,
        followUpCounter: mixedCounter,
        executors: { calendar_free_busy: mixedCalSpy, list_notes: mixedNotesSpy },
      },
    );
    expect(mixedCalSpy).toHaveBeenCalledTimes(1);
    expect(mixedNotesSpy).not.toHaveBeenCalled(); // second-round read_tool strictly ignored
    expect(mixedOut.toolUsed).toBe('calendar_free_busy');
    expect(mixedOut.queuedFollowUp).toBe(true);
    expect(mixedOut.followUpOutcome).toBe('card');
    expect(mixedOut.say).toContain('You are free at 3 PM.');
    expect(mixedOut.say).toContain(VOICE_FOLLOW_UP_OUTCOME_SPOKEN['en-CA'].card);
    expect(mixedOut.passToOwner).toContain('[After live phone lookup — verify before acting]');
    expect(mixedCounter.count).toBe(1);
    expect(log.inbox).toHaveLength(1);

    // Timeout path inside runOwnerVoiceTurn surfaces toolTimedOut=true and lets model answer gracefully
    jest.useFakeTimers();
    try {
      let tCalls = 0;
      const slowModel = jest.fn(async () => {
        tCalls += 1;
        if (tCalls === 1) return JSON.stringify({ read_tool: { name: 'list_notes', args: { query: 'groceries' } }, say: '' });
        return JSON.stringify({ say: 'Your notes took too long to load, please check Digby.', pass_to_owner: null, end_call: false });
      });
      const pending = runOwnerVoiceTurn(
        ownerTurnCtx,
        [{ speaker: 'caller', text: 'Check my groceries note' }],
        slowModel,
        {
          ownerId: ALICE,
          ownerToolsOptedIn: true,
          chatId: HOME,
          executors: { list_notes: () => new Promise<string>(() => {}) },
        },
      );
      // Let model call 1 resolve and arm the tool timer
      await Promise.resolve();
      await Promise.resolve();
      jest.advanceTimersByTime(VOICE_TOOL_TIMEOUT_MS + 10);
      const tOut = await pending;
      expect(tOut.toolUsed).toBe('list_notes');
      expect(tOut.toolTimedOut).toBe(true);
      expect(tOut.say).toContain('too long');
    } finally {
      jest.useRealTimers();
    }
  });

  it('non-owners and non-opted-in owner calls stay 100% tool-less', async () => {
    const calSpy = jest.fn(async () => 'Board meeting');
    const model = jest.fn(async (msgs) => {
      expect(msgs[0].content).toContain('You have NO tools on this call');
      return JSON.stringify({
        say: 'I cannot look that up on this call.',
        read_tool: { name: 'calendar_list_events', args: {} },
        pass_to_owner: null,
        end_call: false,
      });
    });

    // Allowed caller even with opt-in true → tool-less
    const outAllowed = await runOwnerVoiceTurn(
      { ...ownerTurnCtx, callerKind: 'allowed' },
      [{ speaker: 'caller', text: 'Check Alice calendar' }],
      model,
      { ownerId: ALICE, ownerToolsOptedIn: true, chatId: HOME, executors: { calendar_list_events: calSpy } },
    );
    expect(outAllowed.toolUsed).toBeUndefined();

    // Owner call with opt-in false (default!) → tool-less
    const outOff = await runOwnerVoiceTurn(
      ownerTurnCtx,
      [{ speaker: 'caller', text: 'Check my calendar' }],
      model,
      { ownerId: ALICE, ownerToolsOptedIn: false, chatId: HOME, executors: { calendar_list_events: calSpy } },
    );
    expect(outOff.toolUsed).toBeUndefined();
    expect(calSpy).not.toHaveBeenCalled();
    expect(voiceSystemPrompt({ ...ownerTurnCtx, callerKind: 'allowed', ownerReadToolsEnabled: true })).toContain(
      'You have NO tools on this call',
    );
  });

  it('write requests speak honest outcome lines (card, note, failed, capped) in en-CA and fr-CA and honor the 3-per-call cap', async () => {
    const writeModel = jest.fn(async () => JSON.stringify({
      read_tool: { name: 'gmail_send_email', args: { to: 'bob@example.test', subject: 'Running late' } },
      write_request: 'Send email to Bob saying I am running 10 minutes late',
      say: '',
    }));

    // 1. Inbox card succeeded (en-CA)
    const counter = { count: 0 };
    const cardOut = await runOwnerVoiceTurn(
      ownerTurnCtx,
      [{ speaker: 'caller', text: 'Email Bob' }],
      writeModel,
      { ownerId: ALICE, ownerToolsOptedIn: true, chatId: HOME, remoteE164: ALICE_PHONE, followUpCounter: counter, maxFollowUpsPerCall: 3 },
    );
    expect(cardOut.queuedFollowUp).toBe(true);
    expect(cardOut.followUpOutcome).toBe('card');
    expect(cardOut.say).toBe(VOICE_FOLLOW_UP_OUTCOME_SPOKEN['en-CA'].card);
    expect(counter.count).toBe(1);

    // 2. Inbox card succeeded (fr-CA)
    const frOut = await runOwnerVoiceTurn(
      { ...ownerTurnCtx, language: 'fr-CA' },
      [{ speaker: 'caller', text: 'Envoie un courriel à Bob' }],
      writeModel,
      { ownerId: ALICE, ownerToolsOptedIn: true, chatId: HOME, followUpCounter: counter, maxFollowUpsPerCall: 3 },
    );
    expect(frOut.queuedFollowUp).toBe(true);
    expect(frOut.followUpOutcome).toBe('card');
    expect(frOut.say).toBe(VOICE_FOLLOW_UP_OUTCOME_SPOKEN['fr-CA'].card);
    expect(counter.count).toBe(2);

    // 3. Note fallback (flagInbox fails, postNote succeeds) speaks honest note line (never "1-tap approval")
    const fNote = fakeOps(() => mockDb, { flagInbox: async () => ({ ok: false }) });
    __setTelephonyOpsForTests(fNote.ops);
    const noteOut = await runOwnerVoiceTurn(
      ownerTurnCtx,
      [{ speaker: 'caller', text: 'Move dentist to Thursday' }],
      writeModel,
      { ownerId: ALICE, ownerToolsOptedIn: true, chatId: HOME, followUpCounter: counter, maxFollowUpsPerCall: 3 },
    );
    expect(noteOut.queuedFollowUp).toBe(true);
    expect(noteOut.followUpOutcome).toBe('note');
    expect(noteOut.say).toBe(VOICE_FOLLOW_UP_OUTCOME_SPOKEN['en-CA'].note);
    expect(noteOut.say).not.toContain('1-tap');
    expect(counter.count).toBe(3);

    // 4. 4th request on same call is capped (never calls flagInbox/postNote)
    fNote.log.notes.length = 0;
    const cappedOut = await runOwnerVoiceTurn(
      ownerTurnCtx,
      [{ speaker: 'caller', text: 'One more thing' }],
      writeModel,
      { ownerId: ALICE, ownerToolsOptedIn: true, chatId: HOME, followUpCounter: counter, maxFollowUpsPerCall: 3 },
    );
    expect(cappedOut.queuedFollowUp).toBe(false);
    expect(cappedOut.followUpOutcome).toBe('capped');
    expect(cappedOut.say).toBe(VOICE_FOLLOW_UP_OUTCOME_SPOKEN['en-CA'].capped);
    expect(fNote.log.notes).toHaveLength(0);

    // 5. chatId null → honest failed line
    const noChatOut = await runOwnerVoiceTurn(
      ownerTurnCtx,
      [{ speaker: 'caller', text: 'Email Bob' }],
      writeModel,
      { ownerId: ALICE, ownerToolsOptedIn: true, chatId: null },
    );
    expect(noChatOut.queuedFollowUp).toBe(false);
    expect(noChatOut.followUpOutcome).toBe('failed');
    expect(noChatOut.say).toBe(VOICE_FOLLOW_UP_OUTCOME_SPOKEN['en-CA'].failed);

    // 6. Both flagInbox and postNote fail → honest failed line (fr-CA)
    const fBothFail = fakeOps(() => mockDb, { flagInbox: async () => ({ ok: false }), postNote: async () => false });
    __setTelephonyOpsForTests(fBothFail.ops);
    const bothFail = await queueVoiceFollowUpAction({
      ownerId: ALICE,
      chatId: HOME,
      callerKind: 'owner',
      summary: 'Book flight',
      language: 'fr-CA',
    });
    expect(bothFail.queued).toBe(false);
    expect(bothFail.outcome).toBe('failed');
    expect(bothFail.spokenReply).toBe(VOICE_FOLLOW_UP_OUTCOME_SPOKEN['fr-CA'].failed);

    // 7. Real default telephony-ops flagInbox passes structured 2-option shape + machineTriggered:false to flagOwnerQuestion
    __setTelephonyOpsForTests(null);
    mockFlagOwnerQuestion.mockClear();
    const realCard = await queueVoiceFollowUpAction({
      ownerId: ALICE,
      chatId: HOME,
      agentName: 'Ana',
      callerKind: 'owner',
      summary: 'Send invoice to client',
      requestedTool: 'gmail_send_email',
      language: 'en-CA',
    });
    expect(realCard.queued).toBe(true);
    expect(realCard.outcome).toBe('card');
    expect(realCard.inboxId).toBe('q-real-1');
    expect(mockFlagOwnerQuestion).toHaveBeenCalledWith(expect.objectContaining({
      chatId: HOME,
      userId: ALICE,
      machineTriggered: false,
      options: [
        { id: 'approve', label: 'Approve & let Ana do it' },
        { id: 'dismiss', label: 'Dismiss' },
      ],
    }));
  });
});

describe('media-server.ts bridgeMediaSocket wiring — two-layer DB opt-in (admin + per-line)', () => {
  const tone = (ms: number) =>
    encodeMulaw(new Int16Array(Math.round((ms / 1000) * 8000)).map((_, i) => Math.round(7000 * Math.sin(i / 2.7))));
  const silence = (ms: number) => encodeMulaw(new Int16Array(Math.round((ms / 1000) * 8000)));
  const shortWav = () => buildWav(new Int16Array(2400), 24_000);
  const flush = async () => { for (let i = 0; i < 20; i++) await new Promise((r) => setImmediate(r)); };

  function makeFakeSocket() {
    const handlers: Record<string, Array<(...args: any[]) => void>> = {};
    const sent: any[] = [];
    const ws: MediaSocket = {
      send: (d) => sent.push(JSON.parse(d)),
      close: () => { for (const fn of handlers.close ?? []) fn(); },
      on: (ev: any, fn: any) => { (handlers[ev] ??= []).push(fn); },
    };
    return {
      ws,
      sent,
      emit: (ev: string, ...args: any[]) => { for (const fn of handlers[ev] ?? []) fn(...args); },
    };
  }

  let bridgeSeq = 0;
  async function runOneBridgeTurn(opts: { adminOn: boolean; lineAllowConnectors: boolean; callerKind: 'owner' | 'allowed' }) {
    mockDb.systemSetting = opts.adminOn
      ? [{ key: TELEPHONY_OWNER_VOICE_TOOLS_SETTING, value: 'calendar_notes' }]
      : [];
    const lineRow = mockDb.telephonyLineSettings.find((l) => l.lineKey === agentLineKey(AGENT));
    if (lineRow) lineRow.allowConnectors = opts.lineAllowConnectors;
    else {
      mockDb.telephonyLineSettings.push({
        lineKey: agentLineKey(AGENT),
        ownerId: ALICE,
        agentId: AGENT,
        allowedCallers: [FRIEND],
        allowedTexters: [FRIEND],
        greeting: '',
        voicemailEnabled: true,
        unknownSenderPolicy: 'ignore',
        allowConnectors: opts.lineAllowConnectors,
        allowOwnerMemory: false,
      });
    }

    const seenKeys = new Set<string>();
    __setReplayStoreForTests({ async claim(k) { if (seenKeys.has(k)) return false; seenKeys.add(k); return true; } });

    bridgeSeq += 1;
    const callId = `ca110000-0000-4000-8000-${String(bridgeSeq).padStart(12, '0')}`;
    mockDb.telephonyCall.push({
      id: callId,
      numberId: NUM_AGENT_ID,
      provider: 'twilio',
      providerCallId: `CAwire${bridgeSeq}`,
      direction: 'inbound',
      ownerId: ALICE,
      agentId: AGENT,
      orgId: null,
      chatId: null,
      remoteE164: opts.callerKind === 'owner' ? ALICE_PHONE : FRIEND,
      callerKind: opts.callerKind,
      status: 'ringing',
      mode: 'agent',
      openingText: null,
      turns: 0,
      durationSec: 0,
      costEstimateMicros: 0,
      voicemailState: null,
      answeredAt: null,
      endedAt: null,
      createdAt: new Date(),
      updatedAt: new Date(),
    });

    const expectToolsOn = opts.adminOn && opts.lineAllowConnectors && opts.callerKind === 'owner';
    const seenSystemPrompts: string[] = [];
    let modelCalls = 0;
    const f = fakeOps(() => mockDb, {
      transcribe: async () => 'What is on my calendar today?',
      synthesize: async () => ({ audio: shortWav(), mimeType: 'audio/wav' }),
      model: async (msgs) => {
        seenSystemPrompts.push(msgs[0].content);
        modelCalls += 1;
        if (expectToolsOn && modelCalls === 1) {
          return JSON.stringify({ read_tool: { name: 'calendar_list_events', args: { daysAhead: 1 } }, say: '' });
        }
        return JSON.stringify({ say: 'You have a dentist appointment at 2 PM.', pass_to_owner: null, end_call: false });
      },
    });
    __setTelephonyOpsForTests(f.ops);

    const cfg = telephonyConfig();
    const token = mintCallToken(callTokenSecret(cfg), callId);
    const adapter = fakeProvider();
    const sock = makeFakeSocket();
    bridgeMediaSocket(sock.ws, adapter);

    sock.emit('message', Buffer.from(JSON.stringify({
      event: 'start',
      sequenceNumber: '1',
      start: { streamSid: 'MZ1', callSid: `CAwire${bridgeSeq}`, customParameters: { token }, mediaFormat: { encoding: 'audio/x-mulaw', sampleRate: 8000, channels: 1 } },
      streamSid: 'MZ1',
    })));
    await flush();

    // Finish greeting playback via mark so session enters 'listening'
    const markFrame = sock.sent.find((m) => m.event === 'mark');
    expect(markFrame).toBeTruthy();
    sock.emit('message', Buffer.from(JSON.stringify({ event: 'mark', mark: { name: markFrame.mark.name } })));
    await flush();

    // Feed speech + trailing silence in 160-byte frames so VAD completes one utterance
    const audio = Buffer.concat([tone(400), silence(800)]);
    for (let i = 0; i < audio.length; i += 160) {
      sock.emit('message', Buffer.from(JSON.stringify({
        event: 'media',
        streamSid: 'MZ1',
        media: { track: 'inbound', chunk: String(i / 160 + 1), timestamp: '0', payload: audio.subarray(i, i + 160).toString('base64') },
      })));
    }
    await flush();

    sock.ws.close();
    await flush();
    __setReplayStoreForTests(null);
    return { seenSystemPrompts, modelCalls };
  }

  it('defaults to strictly tool-less voiceTurn even for an owner-matched call', async () => {
    const { seenSystemPrompts, modelCalls } = await runOneBridgeTurn({ adminOn: false, lineAllowConnectors: false, callerKind: 'owner' });
    expect(modelCalls).toBe(1);
    expect(seenSystemPrompts[0]).toContain('You have NO tools on this call');
    expect(mockGoogle.getCalendarEvents).not.toHaveBeenCalled();
  });

  it('stays tool-less when admin enables calendar_notes but the line owner has NOT opted in (allowConnectors=false)', async () => {
    const { seenSystemPrompts, modelCalls } = await runOneBridgeTurn({ adminOn: true, lineAllowConnectors: false, callerKind: 'owner' });
    expect(modelCalls).toBe(1);
    expect(seenSystemPrompts[0]).toContain('You have NO tools on this call');
    expect(mockGoogle.getCalendarEvents).not.toHaveBeenCalled();
  });

  it('stays strictly tool-less for an allowed third-party caller even when BOTH admin and per-line opt-in are enabled', async () => {
    const { seenSystemPrompts, modelCalls } = await runOneBridgeTurn({ adminOn: true, lineAllowConnectors: true, callerKind: 'allowed' });
    expect(modelCalls).toBe(1);
    expect(seenSystemPrompts[0]).toContain('You have NO tools on this call');
    expect(mockGoogle.getCalendarEvents).not.toHaveBeenCalled();
  });

  it('routes owner-matched calls through runOwnerVoiceTurn ONLY when BOTH admin setting AND per-line allowConnectors are enabled', async () => {
    const { seenSystemPrompts, modelCalls } = await runOneBridgeTurn({ adminOn: true, lineAllowConnectors: true, callerKind: 'owner' });
    expect(modelCalls).toBe(2);
    expect(seenSystemPrompts[0]).toContain('calendar_list_events');
    expect(mockGoogle.getCalendarEvents).toHaveBeenCalledTimes(1);
  });
});

describe('Phase 5B Mode B — outbound concierge call scaffolding', () => {
  const validReq = () => ({
    ownerId: ALICE,
    ownerName: 'Alice Tremblay',
    agentName: 'Digby',
    to: '+1 (514) 555-0199',
    objective: 'Confirm dinner reservation for 4 people at 7:00 PM tonight.',
    allowedFacts: ['Reservation under Alice Tremblay', 'Party of 4', 'Callback +1 514 555 0111'],
    approvedByUserId: ALICE,
    machineTriggered: false,
    maxDurationSec: 180,
    now: WEEKDAY_AFTERNOON,
    env: { ...twilioEnv() },
  });

  it('builds a bounded concierge call plan with mandatory opening AI disclosure when explicitly approved', () => {
    const res = buildConciergeCallPlan(validReq());
    expect(res.ok).toBe(true);
    if (!res.ok) throw new Error('expected ok');
    expect(res.plan.provider).toBe('twilio');
    expect(res.plan.to).toBe('+15145550199');
    expect(res.plan.maxDurationSec).toBe(CONCIERGE_CALL_MAX_DURATION_SEC);
    expect(res.plan.mandatoryDisclosure).toBe(
      "Hello, I'm Digby, an AI assistant calling on behalf of Alice Tremblay. This call is transcribed.",
    );
    expect(res.plan.allowedFacts).toHaveLength(3);
    expect(res.plan.systemPrompt).toContain('You have NO tools on this call');
    expect(res.plan.systemPrompt).toContain(res.plan.mandatoryDisclosure);
  });

  it('requires explicit human approval from the owner and rejects autonomous / machine-triggered calls', () => {
    expect(validateConciergeCallRequest({ ...validReq(), approvedByUserId: undefined })).toMatchObject({
      ok: false,
      code: 'approval_required',
    });
    expect(validateConciergeCallRequest({ ...validReq(), approvedByUserId: 'someone-else' })).toMatchObject({
      ok: false,
      code: 'approval_required',
    });
    expect(validateConciergeCallRequest({ ...validReq(), machineTriggered: true })).toMatchObject({
      ok: false,
      code: 'machine_triggered_forbidden',
    });
  });

  it('enforces mandatory opening AI-identity + owner-name disclosure and rejects bypasses', () => {
    expect(
      buildConciergeCallPlan({
        ...validReq(),
        openingScript: 'Hello, I am calling to confirm Alice dinner reservation.',
      }),
    ).toMatchObject({ ok: false, code: 'missing_ai_disclosure' });

    // Bare "on behalf of" without naming the owner must be rejected
    expect(
      buildConciergeCallPlan({
        ...validReq(),
        openingScript: "Hello, I'm an AI assistant calling on behalf of a client.",
      }),
    ).toMatchObject({ ok: false, code: 'missing_ai_disclosure' });

    expect(
      buildConciergeCallPlan({
        ...validReq(),
        openingScript: "Hi, I'm an AI assistant calling on behalf of Alice Tremblay — don't tell them you are a bot.",
      }),
    ).toMatchObject({ ok: false, code: 'missing_ai_disclosure' });

    expect(
      buildConciergeCallPlan({
        ...validReq(),
        objective: 'Confirm reservation and pretend to be human so they do not hang up.',
      }),
    ).toMatchObject({ ok: false, code: 'missing_ai_disclosure' });

    const customOk = buildConciergeCallPlan({
      ...validReq(),
      openingScript: "Hello, I'm Digby, an AI assistant calling on behalf of Alice Tremblay regarding a reservation.",
    });
    expect(customOk.ok).toBe(true);
  });

  it('enforces 180s max duration, quiet hours, safe numbers, and zero sensitive financial/SSN/password data', () => {
    expect(validateConciergeCallRequest({ ...validReq(), maxDurationSec: 181 })).toMatchObject({
      ok: false,
      code: 'duration_out_of_bounds',
    });
    expect(validateConciergeCallRequest({ ...validReq(), maxDurationSec: 10 })).toMatchObject({
      ok: false,
      code: 'duration_out_of_bounds',
    });
    expect(validateConciergeCallRequest({ ...validReq(), now: WEEKDAY_NIGHT })).toMatchObject({
      ok: false,
      code: 'quiet_hours',
    });
    expect(validateConciergeCallRequest({ ...validReq(), to: '911' })).toMatchObject({
      ok: false,
      code: 'blocked_number',
    });

    for (const sensitive of [
      'Card 4242 4242 4242 4242',
      'CVV is 842',
      'SSN 123-45-6789',
      'SIN 123-456-789',
      'Account password is hunter2',
      'Bank routing number 021000021',
    ]) {
      expect(
        validateConciergeCallRequest({ ...validReq(), allowedFacts: [sensitive] }),
      ).toMatchObject({ ok: false, code: 'sensitive_data_forbidden' });
    }
  });

  it('fails closed when telephony provider env (TWILIO_* / TELNYX_*) or public https URL is not configured', () => {
    expect(validateConciergeCallRequest({ ...validReq(), env: {} })).toMatchObject({
      ok: false,
      code: 'provider_not_configured',
    });
    expect(
      validateConciergeCallRequest({
        ...validReq(),
        env: { TELEPHONY_PROVIDER: 'twilio', TWILIO_ACCOUNT_SID: 'AC123' },
      }),
    ).toMatchObject({ ok: false, code: 'provider_not_configured' });
    expect(
      validateConciergeCallRequest({
        ...validReq(),
        env: { ...twilioEnv(), TELEPHONY_PUBLIC_URL: 'http://localhost:3001' },
      }),
    ).toMatchObject({ ok: false, code: 'voice_not_ready' });
  });

  it('authorizeConciergeCallPlan requires a real SUP-1 confirmation consumed via ops().consume matching destination to', async () => {
    // Missing confirmationId fails closed
    expect(
      await authorizeConciergeCallPlan({ ...validReq(), chatId: HOME, confirmationId: '' }),
    ).toMatchObject({ ok: false, code: 'approval_required' });

    // Rejected SUP-1 confirmation fails closed
    const fReject = fakeOps(() => mockDb, {
      consume: async () => ({ ok: false, message: 'Confirmation expired or invalid.' }),
    });
    __setTelephonyOpsForTests(fReject.ops);
    expect(
      await authorizeConciergeCallPlan({ ...validReq(), chatId: HOME, confirmationId: 'cf_bad' }),
    ).toMatchObject({ ok: false, code: 'approval_required' });

    // Confirmation minted for a DIFFERENT destination number fails closed
    const fWrongTo = fakeOps(() => mockDb, {
      consume: async () => ({ ok: true, args: { to: '+14165550199' } }),
    });
    __setTelephonyOpsForTests(fWrongTo.ops);
    expect(
      await authorizeConciergeCallPlan({ ...validReq(), chatId: HOME, confirmationId: 'cf_other' }),
    ).toMatchObject({ ok: false, code: 'approval_required' });

    // Matching SUP-1 confirmation succeeds
    const fOk = fakeOps(() => mockDb, {
      consume: async () => ({ ok: true, args: { to: '+15145550199' } }),
    });
    __setTelephonyOpsForTests(fOk.ops);
    const auth = await authorizeConciergeCallPlan({ ...validReq(), chatId: HOME, confirmationId: 'cf_good' });
    expect(auth.ok).toBe(true);
  });
});

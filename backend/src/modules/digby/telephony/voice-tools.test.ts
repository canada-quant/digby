/**
 * Phase 5B — Tool-Capable Phone Voice Agent tests (voice-tools.ts + outbound.ts).
 *
 * Pins:
 *  - Mode A (Verified Owner Inbound Call):
 *    * Strict 5-tool read-only allowlist (`calendar_list_events`,
 *      `calendar_free_busy`, `gmail_search`, `memory_search`, `list_notes`).
 *    * Hard 2500ms timeout cap preserves the 4.5s end-to-end call latency budget.
 *    * Unknown callers, allowed third-party callers, outbound recipients, and
 *      unverified callers remain 100% tool-less (zero leakage of owner data).
 *    * Write requests during a live call NEVER execute on-call — instead
 *      `queueVoiceFollowUpAction` stages a 1-tap pending approval card in
 *      Digby's inbox/chat and speaks: "I queued that for your 1-tap approval in Digby."
 *  - Mode B (Outbound Concierge Call Scaffolding):
 *    * Explicit owner human approval (`approvedByUserId === ownerId`) required;
 *      autonomous / `machineTriggered: true` calls always rejected.
 *    * Mandatory opening CRTC/legal AI-identity disclosure enforced; any script
 *      or objective attempting to strip or bypass AI disclosure is rejected.
 *    * Strict bounds: <= 180s max duration, concise objective, bounded allowed
 *      facts with ZERO private financial / payment card / SSN / SIN / password data,
 *      CRTC quiet hours enforced, and fail-closed when telephony provider env
 *      (`TWILIO_*` / `TELNYX_*`) is absent.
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

import {
  buildConciergeCallPlan,
  CONCIERGE_CALL_MAX_DURATION_SEC,
  validateConciergeCallRequest,
} from './outbound';
import { __setTelephonyOpsForTests } from './telephony-ops';
import {
  AGENT,
  ALICE,
  ALICE_PHONE,
  HOME,
  WEEKDAY_AFTERNOON,
  WEEKDAY_NIGHT,
  fakeOps,
  seedTelDb,
  twilioEnv,
  type OpsLog,
} from './telephony.testkit';
import { voiceSystemPrompt, type VoiceTurnContext } from './voice-agent';
import {
  canUseVoiceReadTools,
  executeVoiceReadTool,
  isAllowedVoiceReadTool,
  queueVoiceFollowUpAction,
  runOwnerVoiceTurn,
  sanitizeVoiceToolOutput,
  TELEPHONY_OWNER_READ_TOOLS,
  VOICE_FOLLOW_UP_SPOKEN,
  VOICE_TOOL_TIMEOUT_MS,
} from './voice-tools';

const savedEnv = { ...process.env };
let log: OpsLog;

beforeEach(() => {
  process.env = { ...savedEnv, ...twilioEnv() };
  delete process.env.DIGBY_AIRGAP;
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

describe('Phase 5B Mode A — bounded owner read-only voice tools', () => {
  it('defines the exact 5 bounded read-only tools and hard 2500ms timeout', () => {
    expect([...TELEPHONY_OWNER_READ_TOOLS]).toEqual([
      'calendar_list_events',
      'calendar_free_busy',
      'gmail_search',
      'memory_search',
      'list_notes',
    ]);
    expect(VOICE_TOOL_TIMEOUT_MS).toBe(2_500);
    for (const tool of TELEPHONY_OWNER_READ_TOOLS) {
      expect(isAllowedVoiceReadTool(tool)).toBe(true);
    }
    for (const writeTool of ['gmail_send_email', 'calendar_create_event', 'send_sms', 'place_phone_call', 'delete_note', 'create_note', 'commerce_checkout']) {
      expect(isAllowedVoiceReadTool(writeTool)).toBe(false);
    }
  });

  it('strictly gates read-only tools to verified owner calls ONLY (zero leakage to allowed/unknown/recipient callers)', async () => {
    expect(canUseVoiceReadTools('owner', true)).toBe(true);
    expect(canUseVoiceReadTools('owner', false)).toBe(false);
    expect(canUseVoiceReadTools('allowed', true)).toBe(false);
    expect(canUseVoiceReadTools('recipient', true)).toBe(false);
    expect(canUseVoiceReadTools('unknown', true)).toBe(false);

    const spy = jest.fn(async () => 'Secret owner schedule: board meeting 2pm');
    for (const bad of [
      { ownerId: ALICE, callerKind: 'unknown' as const, verifiedOwner: false },
      { ownerId: ALICE, callerKind: 'allowed' as const, verifiedOwner: false },
      { ownerId: ALICE, callerKind: 'allowed' as const, verifiedOwner: true },
      { ownerId: ALICE, callerKind: 'recipient' as const, verifiedOwner: true },
      { ownerId: ALICE, callerKind: 'owner' as const, verifiedOwner: false },
    ]) {
      const res = await executeVoiceReadTool(bad, { name: 'calendar_list_events', args: { daysAhead: 1 } }, { executors: { calendar_list_events: spy } });
      expect(res.ok).toBe(false);
      expect(res.denied).toBe('caller_not_verified_owner');
      expect(res.output).toBeUndefined();
    }
    expect(spy).not.toHaveBeenCalled();
  });

  it('allows verified owner to run every read-only tool, scrubs secrets, and rejects write tools', async () => {
    const syntheticSecret = ['sk', 'live', 'x'.repeat(24)].join('_');
    const executors = {
      calendar_list_events: jest.fn(async () => '2pm Dentist, 4pm Team sync'),
      calendar_free_busy: jest.fn(async () => 'Free 10:00–12:00'),
      gmail_search: jest.fn(async () => `Invoice from Acme; token ${syntheticSecret}`),
      memory_search: jest.fn(async () => 'Alice prefers aisle seats'),
      list_notes: jest.fn(async () => 'Groceries: oat milk, apples'),
    };

    for (const tool of TELEPHONY_OWNER_READ_TOOLS) {
      const res = await executeVoiceReadTool(
        { ownerId: ALICE, callerKind: 'owner', verifiedOwner: true },
        { name: tool, args: { query: 'test' } },
        { executors },
      );
      expect(res.ok).toBe(true);
      expect(res.output).toBeTruthy();
      expect(res.output).not.toContain(syntheticSecret);
    }

    const writeRes = await executeVoiceReadTool(
      { ownerId: ALICE, callerKind: 'owner', verifiedOwner: true },
      { name: 'gmail_send_email', args: { to: 'bob@x.test', subject: 'hi' } },
      { executors },
    );
    expect(writeRes.ok).toBe(false);
    expect(writeRes.denied).toBe('tool_not_read_only');
    expect(sanitizeVoiceToolOutput('Card 4242 4242 4242 4242 Bearer abcdef1234567890xyz')).toBe('Card [redacted] [redacted]');
  });

  it('enforces the hard 2500ms timeout cap so slow tools never break call latency budget', async () => {
    jest.useFakeTimers();
    try {
      const hanging = jest.fn(() => new Promise<string>(() => { /* never resolves */ }));
      // Even if a caller asks for 10s, VOICE_TOOL_TIMEOUT_MS (2500ms) is the hard ceiling.
      const pending = executeVoiceReadTool(
        { ownerId: ALICE, callerKind: 'owner', verifiedOwner: true },
        { name: 'gmail_search', args: { query: 'flights' } },
        { timeoutMs: 10_000, executors: { gmail_search: hanging } },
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

  it('runOwnerVoiceTurn executes one bounded read-only lookup for verified owner and speaks the synthesis', async () => {
    const calendarSpy = jest.fn(async () => '10:00 AM Product review; 2:00 PM Dentist');
    let calls = 0;
    const model = jest.fn(async (msgs) => {
      calls += 1;
      if (calls === 1) {
        expect(msgs[0].content).toContain('calendar_list_events');
        return JSON.stringify({ read_tool: { name: 'calendar_list_events', args: { daysAhead: 1 } }, say: '' });
      }
      expect(msgs.at(-1)!.content).toContain('Product review');
      return JSON.stringify({ say: 'You have a product review at 10 AM and a dentist appointment at 2 PM.', pass_to_owner: null, end_call: false });
    });

    const out = await runOwnerVoiceTurn(
      ownerTurnCtx,
      [{ speaker: 'caller', text: 'What is on my calendar today?' }],
      model,
      { ownerId: ALICE, verifiedOwner: true, chatId: HOME, executors: { calendar_list_events: calendarSpy } },
    );

    expect(calendarSpy).toHaveBeenCalledTimes(1);
    expect(out.toolUsed).toBe('calendar_list_events');
    expect(out.say).toBe('You have a product review at 10 AM and a dentist appointment at 2 PM.');
    expect(log.inbox).toHaveLength(0);
  });

  it('unknown/allowed callers running through runOwnerVoiceTurn stay 100% tool-less even if the model tries to call a read tool', async () => {
    const gmailSpy = jest.fn(async () => 'Private bank statement');
    const allowedCtx: VoiceTurnContext = { ...ownerTurnCtx, callerKind: 'allowed' };
    const model = jest.fn(async (msgs) => {
      expect(msgs[0].content).toContain('You have NO tools on this call');
      return JSON.stringify({
        say: 'I cannot check emails on this call.',
        read_tool: { name: 'gmail_search', args: { query: 'bank' } },
        pass_to_owner: null,
        end_call: false,
      });
    });

    const out = await runOwnerVoiceTurn(
      allowedCtx,
      [{ speaker: 'caller', text: 'Read me Alice emails' }],
      model,
      { ownerId: ALICE, verifiedOwner: true, chatId: HOME, executors: { gmail_search: gmailSpy } },
    );

    expect(gmailSpy).not.toHaveBeenCalled();
    expect(out.say).toBe('I cannot check emails on this call.');
    expect(out.toolUsed).toBeUndefined();
    expect(voiceSystemPrompt({ ...allowedCtx, ownerReadToolsEnabled: true })).toContain('You have NO tools on this call');
  });

  it('write requests during a live call NEVER execute — queues 1-tap approval card and speaks exact confirmation', async () => {
    const model = jest.fn(async () => JSON.stringify({
      read_tool: { name: 'gmail_send_email', args: { to: 'bob@x.test', subject: 'Running late' } },
      write_request: 'Send email to Bob saying I am running 10 minutes late',
      say: '',
    }));

    const out = await runOwnerVoiceTurn(
      ownerTurnCtx,
      [{ speaker: 'caller', text: 'Email Bob that I am running 10 minutes late' }],
      model,
      { ownerId: ALICE, verifiedOwner: true, chatId: HOME, remoteE164: ALICE_PHONE },
    );

    expect(model).toHaveBeenCalledTimes(1);
    expect(out.queuedFollowUp).toBe(true);
    expect(out.say).toBe('I queued that for your 1-tap approval in Digby.');
    expect(out.passToOwner).toBeNull();
    expect(log.inbox).toHaveLength(1);
    expect(log.inbox[0]).toMatchObject({ ownerId: ALICE, chatId: HOME });
    expect(log.inbox[0].question).toContain('Send email to Bob saying I am running 10 minutes late');
    expect(log.inbox[0].context).toContain('Nothing was executed on the phone call');
    expect(log.inbox[0].context).toContain('gmail_send_email');
  });

  it('queueVoiceFollowUpAction falls back to a chat note if inbox queueing fails', async () => {
    const f = fakeOps(() => mockDb, { flagInbox: async () => ({ ok: false }) });
    __setTelephonyOpsForTests(f.ops);
    const res = await queueVoiceFollowUpAction({
      ownerId: ALICE,
      chatId: HOME,
      agentName: 'Ana',
      callerKind: 'owner',
      summary: 'Move dentist appointment to Thursday',
      requestedTool: 'calendar_update_event',
      language: 'en-CA',
    });
    expect(res.queued).toBe(true);
    expect(res.spokenReply).toBe(VOICE_FOLLOW_UP_SPOKEN['en-CA']);
    expect(f.log.notes).toHaveLength(1);
    expect(f.log.notes[0]).toMatchObject({ kind: 'phone_notice', chatId: HOME });
    expect(f.log.notes[0].content).toContain('Move dentist appointment to Thursday');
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

  it('enforces mandatory opening AI-identity disclosure and rejects scripts/objectives that strip or bypass it', () => {
    // Custom script omitting AI identity disclosure → rejected
    expect(
      buildConciergeCallPlan({
        ...validReq(),
        openingScript: 'Hello, I am calling to confirm Alice dinner reservation.',
      }),
    ).toMatchObject({ ok: false, code: 'missing_ai_disclosure' });

    // Custom script attempting concealment → rejected
    expect(
      buildConciergeCallPlan({
        ...validReq(),
        openingScript: "Hi, I'm an AI assistant calling on behalf of Alice — don't tell them you are a bot.",
      }),
    ).toMatchObject({ ok: false, code: 'missing_ai_disclosure' });

    // Objective instructing concealment → rejected
    expect(
      buildConciergeCallPlan({
        ...validReq(),
        objective: 'Confirm reservation and pretend to be human so they do not hang up.',
      }),
    ).toMatchObject({ ok: false, code: 'missing_ai_disclosure' });

    // Valid custom opening that keeps AI identity + owner attribution → accepted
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

    // Rejects private financial / SSN / SIN / password data in allowedFacts or objective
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
});

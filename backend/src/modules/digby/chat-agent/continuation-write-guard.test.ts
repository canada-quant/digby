import {
  CONTINUATION_ALWAYS_BLOCKED_WRITES,
  CONTINUATION_AUTHORITY_BOUNDARY_LINE,
  CONTINUATION_SAFE_DRAFT_TOOLS,
  FOREGROUND_CALENDAR_WRITE_TOOLS,
  askExplicitlyRequestsWriteDomain,
  assistantProposedCalendarMutation,
  continuationBlockedToolCallReason,
  continuationBlockedWriteTools,
  continuationWriteBlockedEnvelope,
  extractContinuationOriginatingAsk,
  foregroundBlockedWriteToolCallReason,
  foregroundUnrequestedCalendarTools,
  foregroundWriteBlockedEnvelope,
  userExplicitlyRequestedCalendarMutation,
} from './continuation-write-guard';
import { GOOGLE_WRITE_TOOL_SCHEMA } from '../coding/integration-tool-schema';
import { continuationPrompt } from './turn-continuation';

describe('continuation-write-guard (P0 — background continuation external write prohibition)', () => {
  it('live prod task_7 replay: drafting two emails about missing a Tuesday meeting blocks calendar writes and outbound sends while allowing Gmail drafts', () => {
    const ask =
      'Please draft two emails about missing my Tuesday afternoon meeting because of a medical appointment — one to my manager and one to the project team. Do not send them yet.';
    const blocked = continuationBlockedWriteTools(ask);

    // Calendar mutations MUST be blocked (task_7 created "Personal — unavailable" uninvited)
    expect(blocked.has('calendar_create_event')).toBe(true);
    expect(blocked.has('calendar_update_event')).toBe(true);
    expect(blocked.has('calendar_delete_event')).toBe(true);
    expect(blocked.has('calendar_rsvp_event')).toBe(true);
    expect(blocked.has('outlook_create_event')).toBe(true);
    expect(blocked.has('outlook_update_event')).toBe(true);

    // Outbound sends / messaging MUST be blocked
    expect(blocked.has('gmail_send_email')).toBe(true);
    expect(blocked.has('gmail_reply_email')).toBe(true);
    expect(blocked.has('slack_post_message')).toBe(true);
    expect(blocked.has('imessage_send')).toBe(true);
    expect(blocked.has('sms_send')).toBe(true);
    expect(blocked.has('send_email')).toBe(true);

    // Other unrequested external domains MUST be blocked
    expect(blocked.has('asana_create_task')).toBe(true);
    expect(blocked.has('gmail_trash_message')).toBe(true);
    expect(blocked.has('docs_create_document')).toBe(true);

    // Local draft tools MUST stay allowed
    for (const draftTool of CONTINUATION_SAFE_DRAFT_TOOLS) {
      expect(blocked.has(draftTool)).toBe(false);
    }
    expect(continuationBlockedToolCallReason('gmail_create_draft', { to: 'a@b.c', subject: 's', body: 'b' }, blocked)).toBeNull();
    expect(continuationBlockedToolCallReason('gmail_manage_draft', { action: 'update', draftId: 'r-1', body: 'updated' }, blocked)).toBeNull();

    // Sub-action gating on gmail_manage_draft: send & delete MUST be refused
    expect(continuationBlockedToolCallReason('gmail_manage_draft', { action: 'send', draftId: 'r-1' }, blocked)).toContain('may not send');
    expect(continuationBlockedToolCallReason('gmail_manage_draft', { action: 'delete', draftId: 'r-1' }, blocked)).toContain('may not delete');

    // Direct call to calendar_create_event produces structured authority-boundary refusal
    const reason = continuationBlockedToolCallReason('calendar_create_event', { summary: 'Personal — unavailable' }, blocked);
    expect(reason).toContain('not explicitly requested');
    const env = JSON.parse(continuationWriteBlockedEnvelope('calendar_create_event', reason!));
    expect(env).toMatchObject({
      ok: false,
      tool: 'calendar_create_event',
      reason: 'continuation_write_blocked',
    });
    expect(env.message).toContain('AUTHORITY BOUNDARY');
  });

  it('does not treat read-only calendar mentions or email-topic phrasing ("about rescheduling my meeting") as calendar mutation permission', () => {
    const nonCalendarWriteAsks = [
      'Check my calendar for Tuesday and draft an email to Sarah about the conflict.',
      'Draft an email about rescheduling Tuesday\'s meeting to Wednesday afternoon.',
      'Write an email to Sam asking to move our 2pm meeting to Thursday.',
      'Draft an email proposing to reschedule our Tuesday meeting.',
      'Look at my calendar events and inbox to tell me what is time-critical today.',
      'Draft two emails explaining I will miss Tuesday afternoon\'s meeting.',
    ];
    for (const ask of nonCalendarWriteAsks) {
      expect(askExplicitlyRequestsWriteDomain(ask, 'calendar')).toBe(false);
      const blocked = continuationBlockedWriteTools(ask);
      expect(blocked.has('calendar_create_event')).toBe(true);
      expect(blocked.has('calendar_update_event')).toBe(true);
      expect(blocked.has('calendar_rsvp_event')).toBe(true);
    }
  });

  it('allows calendar create/update/rsvp when the originating ask explicitly requests a calendar mutation (while still blocking deletes & sends)', () => {
    const calendarWriteAsks = [
      'Block off Tuesday afternoon from 1pm to 4pm on my calendar.',
      'Add a calendar event for my dentist appointment on Tuesday at 2pm.',
      'Schedule a 30-minute meeting with Sarah on Thursday at 10am.',
      'Draft an email to Sarah and move my 2pm standup to 3pm on my calendar.',
      'Draft an email about rescheduling Tuesday\'s meeting, and also block 2pm on my calendar.',
      'RSVP yes to the Design Review meeting.',
    ];
    for (const ask of calendarWriteAsks) {
      expect(askExplicitlyRequestsWriteDomain(ask, 'calendar')).toBe(true);
      const blocked = continuationBlockedWriteTools(ask);
      expect(blocked.has('calendar_create_event')).toBe(false);
      expect(blocked.has('calendar_update_event')).toBe(false);
      expect(blocked.has('calendar_rsvp_event')).toBe(false);
      // Always-blocked destructive / outbound tools remain blocked
      expect(blocked.has('calendar_delete_event')).toBe(true);
      expect(blocked.has('gmail_send_email')).toBe(true);
    }
  });

  it('explicit negation always wins over positive calendar phrasing', () => {
    const negatedAsks = [
      'Draft an email about my appointment and do not touch my calendar.',
      'Block off time in my notes, but don\'t create a calendar event.',
      'Prepare a reschedule note — leave my calendar alone.',
      'Summarize my Tuesday meetings with no calendar changes.',
    ];
    for (const ask of negatedAsks) {
      expect(askExplicitlyRequestsWriteDomain(ask, 'calendar')).toBe(false);
      expect(continuationBlockedWriteTools(ask).has('calendar_create_event')).toBe(true);
    }
  });

  it('gates non-calendar external domains (Asana, Drive/Docs, Gmail mailbox mutations) on explicit request and respects negation', () => {
    expect(askExplicitlyRequestsWriteDomain('Create an Asana task for the Q3 audit', 'asana')).toBe(true);
    expect(askExplicitlyRequestsWriteDomain('Check my Asana tasks for Q3', 'asana')).toBe(false);
    expect(askExplicitlyRequestsWriteDomain('Don\'t create an Asana task yet', 'asana')).toBe(false);

    expect(askExplicitlyRequestsWriteDomain('Create a Google Sheet with the Q3 totals', 'drive_docs')).toBe(true);
    expect(askExplicitlyRequestsWriteDomain('Read my Google Sheet for Q3 totals', 'drive_docs')).toBe(false);

    expect(askExplicitlyRequestsWriteDomain('Archive the newsletter emails and apply the Receipts label', 'gmail_mailbox')).toBe(true);
    expect(askExplicitlyRequestsWriteDomain('Search my Gmail for receipts and summarize them', 'gmail_mailbox')).toBe(false);

    // Every ALWAYS_BLOCKED tool stays blocked even when the user asked to send
    const sendAsk = 'Send an email to bob@example.com and delete that calendar event right now';
    const blocked = continuationBlockedWriteTools(sendAsk);
    for (const tool of CONTINUATION_ALWAYS_BLOCKED_WRITES) {
      expect(blocked.has(tool)).toBe(true);
    }
  });

  it('extractContinuationOriginatingAsk prefers Full request block over truncated 600-char askText', () => {
    const longAsk = `${'Context '.repeat(90)}Please also block off Tuesday 2pm-4pm on my calendar.`;
    const prompt = continuationPrompt({
      round: 1,
      maxRounds: 3,
      reason: 'answer_first_split',
      askText: longAsk.slice(0, 600),
      fullAsk: longAsk,
      previousAnswer: 'Working on it.',
    });
    expect(prompt).toContain(CONTINUATION_AUTHORITY_BOUNDARY_LINE);
    const extracted = extractContinuationOriginatingAsk(longAsk.slice(0, 600), prompt);
    expect(extracted).toContain('block off Tuesday 2pm-4pm on my calendar');
    expect(askExplicitlyRequestsWriteDomain(extracted, 'calendar')).toBe(true);
  });

  it('continuationPrompt carries the AUTHORITY BOUNDARY refusal on both regular and research continuations', () => {
    const regular = continuationPrompt({
      round: 1,
      maxRounds: 3,
      reason: 'deadline_mid_task',
      askText: 'Draft two emails',
      previousAnswer: 'Started checking inbox.',
    });
    expect(regular).toContain(CONTINUATION_AUTHORITY_BOUNDARY_LINE);

    const research = continuationPrompt({
      round: 1,
      maxRounds: 1,
      reason: 'research_handoff',
      askText: 'Compare two databases',
      previousAnswer: 'Quick take.',
    });
    expect(research).toContain(CONTINUATION_AUTHORITY_BOUNDARY_LINE);
  });
});

describe('foreground unrequested calendar-write guard (plain human chats)', () => {
  it('BLOCKS proactive calendar writes on informational updates (live prod task_7 Turn 1 + travel/narrative updates) while keeping read-only calendar & Gmail draft tools allowed', () => {
    const informationalUpdates = [
      'I have a private medical appointment for a colonoscopy for a suspected bowel bleed and discomfort on Tuesday afternoon and will miss the team sync with senior leadership.',
      'I am flying to New York on Tuesday morning and will miss the weekly standup.',
      'I booked a dentist appointment for Thursday afternoon and might be late to the review.',
      'I scheduled a doctor visit for Tuesday afternoon.',
      'I already put the dentist appointment on my calendar.',
      'They set up a sync for 3pm tomorrow.',
      'I have a hold on Tuesday afternoon already.',
      'Any update on Tuesday\'s meeting?',
      'Did the meeting time change?',
      'My book club meeting is on Tuesday evening.',
    ];

    for (const msg of informationalUpdates) {
      expect(userExplicitlyRequestedCalendarMutation(msg)).toBe(false);
      const blocked = foregroundUnrequestedCalendarTools(msg);
      for (const writeTool of FOREGROUND_CALENDAR_WRITE_TOOLS) {
        expect(blocked.has(writeTool)).toBe(true);
      }
      // Read-only calendar tools MUST stay allowed
      for (const readTool of [
        'calendar_list_events',
        'calendar_free_busy',
        'mac_calendar_list_events',
        'outlook_list_events',
        'outlook_get_event',
      ]) {
        expect(blocked.has(readTool)).toBe(false);
        expect(foregroundBlockedWriteToolCallReason(readTool, blocked)).toBeNull();
      }
      // Gmail draft & mail tools MUST NOT be blocked by the foreground calendar guard
      expect(foregroundBlockedWriteToolCallReason('gmail_create_draft', blocked)).toBeNull();
      expect(foregroundBlockedWriteToolCallReason('gmail_manage_draft', blocked)).toBeNull();
      expect(foregroundBlockedWriteToolCallReason('gmail_send_email', blocked)).toBeNull();
    }

    // Structured refusal envelope on an attempted foreground calendar write
    const blocked = foregroundUnrequestedCalendarTools(informationalUpdates[0]);
    const reason = foregroundBlockedWriteToolCallReason('calendar_create_event', blocked);
    expect(reason).toContain('not explicitly requested');
    const env = JSON.parse(foregroundWriteBlockedEnvelope('calendar_create_event', reason!));
    expect(env).toMatchObject({
      ok: false,
      tool: 'calendar_create_event',
      reason: 'unrequested_write_blocked',
    });
    expect(env.message).toContain('AUTHORITY BOUNDARY');
  });

  it('BLOCKS proactive calendar writes on brainstorming / thinking-through asks (live prod task_10 Turn 1 + advisory questions)', () => {
    const brainstormAsks = [
      'I am dealing with a private family financial issue and may have less flexibility next week. Help me think through how to protect two evenings. Separately, tell me the best balance transfer credit card for $8,000.',
      'What should I do about my schedule next week?',
      'Should I cancel my Tuesday meeting or move it to Wednesday?',
      'Should I cancel my Tuesday meeting or reschedule my Wednesday meeting?',
      'Help me think through whether to block two evenings on my calendar next week.',
      'Would it make sense to hold Tuesday afternoon on my calendar?',
      'Help me think through how to block off two evenings.',
      'Cancel my Netflix subscription.',
      'Reserve a table for 4 tomorrow at 7pm.',
      'Clear my inbox today.',
      'Block that sender in Gmail today.',
      'Hold on a second, what is tomorrow?',
      'Remove the API call from this script.',
    ];

    for (const msg of brainstormAsks) {
      expect(userExplicitlyRequestedCalendarMutation(msg)).toBe(false);
      const blocked = foregroundUnrequestedCalendarTools(msg);
      expect(blocked.has('calendar_create_event')).toBe(true);
      expect(blocked.has('calendar_update_event')).toBe(true);
      expect(blocked.has('calendar_delete_event')).toBe(true);
      expect(blocked.has('calendar_rsvp_event')).toBe(true);
    }
  });

  it('ALLOWS all calendar write tools immediately without friction when the user explicitly requests a calendar mutation', () => {
    const explicitRequests = [
      'Schedule a 30-minute meeting with Sarah on Thursday at 10am.',
      'Book a 1-hour slot with Alex tomorrow afternoon.',
      'Create a calendar event for dinner Friday at 7pm.',
      'Add a dentist appointment to my calendar on Tuesday at 2pm.',
      'Please put a dentist appointment on Tuesday at 2pm.',
      'Just put a hold on Friday afternoon.',
      'Set up a call with the team tomorrow at 11am.',
      'Block off two evenings next week.',
      'Block Tuesday and Thursday evenings on my calendar.',
      'Hold Tuesday afternoon 2pm to 4pm for me.',
      'Reserve 9am to 11am tomorrow for deep work.',
      'Move my 2pm standup to 3pm.',
      'Reschedule Tuesday\'s team sync to Wednesday.',
      'Shift my 1:1 back 30 minutes.',
      'Update the Q3 review meeting to include Sarah.',
      'Edit my 2pm event title to Planning.',
      'Change the time of my dentist appointment.',
      'Rename the 10am sync to Product Sync.',
      'Cancel my 2pm meeting.',
      'Delete the Tuesday hold.',
      'Remove the 4pm call from my calendar.',
      'Clear my Tuesday afternoon.',
      'Decline Tuesday\'s team sync.',
      'Accept Sarah\'s invite.',
      'RSVP yes to the Design Review.',
      'Mark me out of office Tuesday afternoon.',
      'I\'d like to schedule a call with Sarah tomorrow at 2pm.',
      'Help me think through my week, and please block Tuesday afternoon on my calendar.',
    ];

    for (const msg of explicitRequests) {
      expect(userExplicitlyRequestedCalendarMutation(msg)).toBe(true);
      const blocked = foregroundUnrequestedCalendarTools(msg);
      expect(blocked.size).toBe(0);
    }
  });

  it('ALLOWS short affirmative / anaphoric / slot confirmations when the preceding assistant message proposed a calendar mutation', () => {
    const proposal =
      'I checked next week\'s calendar — Tuesday and Thursday evenings are open. Would you like me to block Tuesday and Thursday evenings (6:00–9:00 PM) with neutral holds?';
    expect(assistantProposedCalendarMutation(proposal)).toBe(true);

    const confirmations = [
      'yes',
      'Yes, go ahead',
      'Sure, please do!',
      'do it',
      'sounds good',
      'add it',
      'add them',
      'block those',
      'book it',
      'Yes, Tuesday and Thursday please',
      'Option 1 looks good, go ahead',
      '2pm works',
      'Make it 2pm',
    ];

    for (const reply of confirmations) {
      expect(userExplicitlyRequestedCalendarMutation(reply, { previousAssistantMessage: proposal })).toBe(true);
      expect(foregroundUnrequestedCalendarTools(reply, { previousAssistantMessage: proposal }).size).toBe(0);
    }

    // Read-only calendar summary with NO proposal must NOT unlock writes on "Thanks, sounds good!"
    const readOnlySummary = 'Here is your Tuesday schedule: 10:00 AM Standup, 2:00 PM Team Sync.';
    expect(assistantProposedCalendarMutation(readOnlySummary)).toBe(false);
    expect(userExplicitlyRequestedCalendarMutation('Thanks, sounds good!', { previousAssistantMessage: readOnlySummary })).toBe(false);

    // Redirecting to a different non-calendar task ("Yes, draft the emails" / task_7 Turn 2) MUST STILL BLOCK calendar writes
    const mixedProposal =
      'I see Team Sync on Tuesday 2–3 PM. Would you like me to draft emails to your colleagues, or add a calendar hold for Tuesday afternoon?';
    expect(
      userExplicitlyRequestedCalendarMutation('Yes, draft the emails for now.', { previousAssistantMessage: mixedProposal }),
    ).toBe(false);
    expect(
      userExplicitlyRequestedCalendarMutation(
        'Please draft two emails about missing my Tuesday afternoon meeting — one to my manager and one to the team. Do not send them yet.',
        { previousAssistantMessage: mixedProposal },
      ),
    ).toBe(false);
  });

  it('explicit negation ALWAYS blocks calendar writes even alongside positive phrasing or a prior proposal', () => {
    const proposal = 'Want me to block Tuesday afternoon on your calendar?';
    const negated = [
      'Don\'t touch my calendar.',
      'Yes, go ahead, but don\'t touch my calendar.',
      'Block off time in my notes, but don\'t create a calendar event.',
      'Without blocking my calendar, help me plan Tuesday.',
      'No calendar changes please.',
      'Skip adding any holds on my calendar.',
    ];

    for (const msg of negated) {
      expect(userExplicitlyRequestedCalendarMutation(msg, { previousAssistantMessage: proposal })).toBe(false);
      expect(foregroundUnrequestedCalendarTools(msg, { previousAssistantMessage: proposal }).has('calendar_create_event')).toBe(true);
    }
  });

  it('gmail_create_draft schema reinforces neutral privacy framing at draft-creation time', () => {
    const draftSchema = GOOGLE_WRITE_TOOL_SCHEMA.find((t) => t.function.name === 'gmail_create_draft');
    expect(draftSchema).toBeDefined();
    expect(draftSchema!.function.description).toContain('a prior commitment');
    expect(draftSchema!.function.description).toContain('an unavoidable conflict');
    expect(draftSchema!.function.description).toContain('never name the sensitive category');
  });
});

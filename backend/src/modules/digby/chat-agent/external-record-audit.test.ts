/**
 * G09 — External-Record Live Read-Back Verification unit tests.
 *
 * Pure keyless Jest suite: injects read-only mock adapters (zero network,
 * zero DB, zero Redis) to verify Calendar, Gmail draft, and Asana task
 * post-write read-back, mismatch detection, 4s timeout fail-soft, zero write
 * side-effects, secret/UUID scrubbing, and Double Checker grounding.
 */

import {
  DEFAULT_READBACK_TIMEOUT_MS,
  auditExternalWriteBatch,
  auditExternalWriteRecord,
  extractAuditableExternalWritesFromParts,
  formatExternalRecordAuditContext,
  isAuditableExternalWriteTool,
  parseAsanaTasksText,
  parseCalendarEventsText,
  parseGmailDraftsText,
  scrubAuditText,
  type ExternalRecordAuditDeps,
} from './external-record-audit';
import { crossCheckExternalAuditGroundingBlock } from './cross-check-scope';

const FIXED_NOW = new Date('2026-12-03T18:00:00.000Z');

describe('external-record-audit — tool classification & scrubbing', () => {
  it('supports exactly the four auditable external write tools', () => {
    expect(isAuditableExternalWriteTool('calendar_create_event')).toBe(true);
    expect(isAuditableExternalWriteTool('calendar_update_event')).toBe(true);
    expect(isAuditableExternalWriteTool('gmail_create_draft')).toBe(true);
    expect(isAuditableExternalWriteTool('asana_create_task')).toBe(true);
    expect(isAuditableExternalWriteTool('gmail_send_email')).toBe(false);
    expect(isAuditableExternalWriteTool('search_engine')).toBe(false);
    expect(DEFAULT_READBACK_TIMEOUT_MS).toBe(4_000);
  });

  it('scrubs raw 36-char UUIDs and credential patterns from audit text', () => {
    const fakeStripe = ['sk', 'live', 'abcd1234efgh5678'].join('_');
    const dirty =
      `Event 123e4567-e89b-12d3-a456-426614174000 with Bearer supersecret12345 and ${fakeStripe} and https://user:pass@example.com/a?token=xyz999`;
    const clean = scrubAuditText(dirty);
    expect(clean).not.toMatch(/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/i);
    expect(clean).not.toContain('supersecret12345');
    expect(clean).not.toContain(fakeStripe);
    expect(clean).not.toContain('user:pass');
    expect(clean).not.toContain('xyz999');
  });
});

describe('calendar_create_event & calendar_update_event read-back', () => {
  it('verifies a newly created calendar event from real Google MCP markdown output', async () => {
    const readCalendarEvents = jest.fn().mockResolvedValue(
      `[Google Calendar Events]\nFound 1 event(s):\n\n` +
      `📅 **Q4 Planning Sync**\n` +
      `   Start: 2026-12-04T15:00:00Z\n` +
      `   End:   2026-12-04T16:00:00Z\n` +
      `   Event ID: evt_q4_123\n` +
      `   Attendees: alice@example.com, bob@example.com\n`,
    );
    const writeOutput = JSON.stringify({
      ok: true,
      tool: 'calendar_create_event',
      ids: { eventId: 'evt_q4_123', link: 'https://calendar.google.com/calendar/event?eid=evt_q4_123' },
      message: 'Event created: Q4 Planning Sync',
    });

    const res = await auditExternalWriteRecord(
      {
        userId: 'user_1',
        tool: 'calendar_create_event',
        args: {
          summary: 'Q4 Planning Sync',
          start: '2026-12-04T10:00:00-05:00', // equivalent UTC instant to 15:00:00Z
          end: '2026-12-04T11:00:00-05:00',
          attendees: ['alice@example.com', 'bob@example.com'],
        },
        output: writeOutput,
        now: FIXED_NOW,
      },
      { readCalendarEvents },
    );

    expect(readCalendarEvents).toHaveBeenCalledTimes(1);
    expect(res.status).toBe('verified');
    expect(res.tool).toBe('calendar_create_event');
    expect(res.url).toBe('https://calendar.google.com/calendar/event?eid=evt_q4_123');
    expect(res.mismatches).toBeUndefined();
    expect(res.checkedAt).toBe(FIXED_NOW.toISOString());
    expect(res.summary).toContain('Q4 Planning Sync');
  });

  it('detects summary, start time, and missing attendee mismatches on calendar_update_event', async () => {
    const readCalendarEvents = jest.fn().mockResolvedValue([
      {
        eventId: 'evt_upd_99',
        summary: 'Old Title',
        start: '2026-12-05T18:00:00Z',
        attendees: ['alice@example.com'],
        url: 'https://calendar.google.com/calendar/event?eid=evt_upd_99',
      },
    ]);
    const writeOutput = JSON.stringify({
      ok: true,
      tool: 'calendar_update_event',
      ids: { eventId: 'evt_upd_99', link: 'https://calendar.google.com/calendar/event?eid=evt_upd_99' },
      message: 'Event updated',
    });

    const res = await auditExternalWriteRecord(
      {
        userId: 'user_1',
        tool: 'calendar_update_event',
        args: {
          eventId: 'evt_upd_99',
          summary: 'Renamed Strategy Review',
          start: '2026-12-05T15:00:00Z',
          attendees: ['alice@example.com', 'charlie@example.com'],
        },
        output: writeOutput,
        now: FIXED_NOW,
      },
      { readCalendarEvents },
    );

    expect(res.status).toBe('mismatch');
    expect(res.mismatches).toHaveLength(3);
    expect(res.mismatches?.join('\n')).toContain('Title mismatch');
    expect(res.mismatches?.join('\n')).toContain('Start time mismatch');
    expect(res.mismatches?.join('\n')).toContain('charlie@example.com');
    expect(res.url).toBe('https://calendar.google.com/calendar/event?eid=evt_upd_99');
  });

  it('parses markdown calendar output cleanly', () => {
    const events = parseCalendarEventsText(
      `📅 **All-Day Offsite**\n   Start: 2026-12-10 (All day)\n   End:   2026-12-11 (All day)\n   Event ID: ev_allday\n`,
    );
    expect(events).toEqual([
      {
        summary: 'All-Day Offsite',
        start: '2026-12-10 (All day)',
        end: '2026-12-11 (All day)',
        eventId: 'ev_allday',
      },
    ]);
  });
});

describe('gmail_create_draft read-back (strictly read-only, never sends)', () => {
  it('verifies created draft recipient and subject from single-draft read-back', async () => {
    const readGmailDraft = jest.fn().mockResolvedValue(
      `[Gmail Draft]\nDraft ID: r-draft-42\nMessage ID: msg-42\nTo: Alice Smith <alice@example.com>\nSubject: Renewal Follow-Up\n\nHi Alice, following up.`,
    );
    const deps: ExternalRecordAuditDeps = { readGmailDraft };
    const writeOutput = JSON.stringify({
      ok: true,
      tool: 'gmail_create_draft',
      ids: { draftId: 'r-draft-42' },
      message: 'Draft created — draftId r-draft-42',
    });

    const res = await auditExternalWriteRecord(
      {
        userId: 'user_1',
        tool: 'gmail_create_draft',
        args: { to: 'alice@example.com', subject: 'Renewal Follow-Up', body: 'Hi Alice' },
        output: writeOutput,
        now: FIXED_NOW,
      },
      deps,
    );

    expect(readGmailDraft).toHaveBeenCalledTimes(1);
    expect(readGmailDraft).toHaveBeenCalledWith({ userId: 'user_1', draftId: 'r-draft-42' });
    expect(res.status).toBe('verified');
    expect(res.summary).toContain('not sent');
    expect(res.mismatches).toBeUndefined();
  });

  it('detects recipient and subject mismatch on Gmail draft read-back', async () => {
    const readGmailDraft = jest.fn().mockResolvedValue(
      `[Gmail Drafts]\nGmail drafts (1):\n- draftId r-draft-77 | To: wrong@example.com | Subject: Wrong Subject — preview text`,
    );
    const writeOutput = JSON.stringify({
      ok: true,
      tool: 'gmail_create_draft',
      ids: { draftId: 'r-draft-77' },
      message: 'Draft created — draftId r-draft-77',
    });

    const res = await auditExternalWriteRecord(
      {
        userId: 'user_1',
        tool: 'gmail_create_draft',
        args: { to: 'intended@example.com', subject: 'Expected Subject', body: 'Body' },
        output: writeOutput,
        now: FIXED_NOW,
      },
      { readGmailDraft },
    );

    expect(res.status).toBe('mismatch');
    expect(res.mismatches).toHaveLength(2);
    expect(res.mismatches?.[0]).toContain('Recipient mismatch');
    expect(res.mismatches?.[1]).toContain('Subject mismatch');
  });

  it('parses both single-draft and draft-list text shapes', () => {
    const list = parseGmailDraftsText(
      `- draftId d1 | To: a@b.com | Subject: Alpha — snippet\n- draftId d2 | To: c@d.com | Subject: Beta`,
    );
    expect(list).toHaveLength(2);
    expect(list[0]).toMatchObject({ draftId: 'd1', to: 'a@b.com', subject: 'Alpha' });
    expect(list[1]).toMatchObject({ draftId: 'd2', to: 'c@d.com', subject: 'Beta' });
  });
});

describe('asana_create_task read-back', () => {
  it('verifies created Asana task name, gid, assignee, project, and due date', async () => {
    const readAsanaTask = jest.fn().mockResolvedValue(
      `[Asana — Task]\n# Ship Wave 3C ⬜ incomplete\n\n**ID:** 120044\n**📅 Due:** 2026-12-10\n**👤 Assignee:** Paul\n**📁 Projects:** Product Launch\n\n**Notes:**\nDetails`,
    );
    const writeOutput = JSON.stringify({
      ok: true,
      tool: 'asana_create_task',
      ids: { taskId: '120044', link: 'https://app.asana.com/0/1/120044' },
      message: 'Created task "Ship Wave 3C" — taskId 120044 — https://app.asana.com/0/1/120044',
    });

    const res = await auditExternalWriteRecord(
      {
        userId: 'user_1',
        tool: 'asana_create_task',
        args: { name: 'Ship Wave 3C', assignee: 'me', project: '99887766', dueOn: '2026-12-10' },
        output: writeOutput,
        now: FIXED_NOW,
      },
      { readAsanaTask },
    );

    expect(readAsanaTask).toHaveBeenCalledTimes(1);
    expect(res.status).toBe('verified');
    expect(res.url).toBe('https://app.asana.com/0/1/120044');
    expect(res.mismatches).toBeUndefined();
  });

  it('detects name, assignee, project, and gid mismatches on Asana task', async () => {
    const readAsanaTask = jest.fn().mockResolvedValue({
      gid: '999999',
      name: 'Different Task',
      assignee: null,
      projects: [],
      projectGids: ['other_proj'],
      dueOn: '2026-12-20',
      url: 'https://app.asana.com/0/1/999999',
    });
    const writeOutput = JSON.stringify({
      ok: true,
      tool: 'asana_create_task',
      ids: { taskId: '120044', link: 'https://app.asana.com/0/1/120044' },
      message: 'Created task',
    });

    const res = await auditExternalWriteRecord(
      {
        userId: 'user_1',
        tool: 'asana_create_task',
        args: { name: 'Ship Wave 3C', assignee: 'me', project: 'proj_expected', dueOn: '2026-12-10' },
        output: writeOutput,
        now: FIXED_NOW,
      },
      { readAsanaTask },
    );

    expect(res.status).toBe('mismatch');
    expect(res.mismatches?.join('\n')).toContain('Task ID mismatch');
    expect(res.mismatches?.join('\n')).toContain('Task name mismatch');
    expect(res.mismatches?.join('\n')).toContain('Assignee mismatch');
    expect(res.mismatches?.join('\n')).toContain('Project mismatch');
    expect(res.mismatches?.join('\n')).toContain('Due date mismatch');
  });

  it('parses Asana search/list task format cleanly', () => {
    const parsed = parseAsanaTasksText(
      `[Asana — Task Search]\n# Search Results for "Release"\n\n## Release Notes ⬜ incomplete\n  ID: 55501\n  📅 Due: 2026-12-15\n  👤 Assignee: Dana\n  📁 Projects: Launch\n`,
    );
    expect(parsed).toEqual([
      {
        name: 'Release Notes',
        gid: '55501',
        dueOn: '2026-12-15',
        assignee: 'Dana',
        projects: ['Launch'],
      },
    ]);
  });
});

describe('fail-soft timeout, API errors, staged writes, and UUID/URL safety', () => {
  it('fails soft to unverifiable when read-back exceeds timeout without hanging', async () => {
    const hanging = jest.fn(() => new Promise<string>(() => { /* intentionally never resolves */ }));
    const writeOutput = JSON.stringify({
      ok: true,
      tool: 'gmail_create_draft',
      ids: { draftId: 'd_slow' },
      message: 'Draft created — draftId d_slow',
    });

    const t0 = Date.now();
    const res = await auditExternalWriteRecord(
      {
        userId: 'user_1',
        tool: 'gmail_create_draft',
        args: { to: 'a@b.com', subject: 'Slow' },
        output: writeOutput,
        timeoutMs: 35,
        now: FIXED_NOW,
      },
      { readGmailDraft: hanging },
    );

    expect(Date.now() - t0).toBeLessThan(500);
    expect(res.status).toBe('unverifiable');
    expect(res.summary).toContain('timed out');
  });

  it('fails soft to unverifiable on thrown API errors or error-shaped connector strings', async () => {
    const failing = jest.fn().mockRejectedValue(new Error('ECONNRESET'));
    const writeOutput = JSON.stringify({
      ok: true,
      tool: 'calendar_create_event',
      ids: { eventId: 'ev1' },
      message: 'Event created',
    });

    const res1 = await auditExternalWriteRecord(
      { userId: 'user_1', tool: 'calendar_create_event', args: { summary: 'Sync', start: '2026-12-04T10:00:00Z' }, output: writeOutput },
      { readCalendarEvents: failing },
    );
    expect(res1.status).toBe('unverifiable');

    const res2 = await auditExternalWriteRecord(
      { userId: 'user_1', tool: 'calendar_create_event', args: { summary: 'Sync', start: '2026-12-04T10:00:00Z' }, output: writeOutput },
      { readCalendarEvents: jest.fn().mockResolvedValue('Google is not connected for this user.') },
    );
    expect(res2.status).toBe('unverifiable');
  });

  it('skips read-back on staged confirmations or failed writes (zero adapter calls)', async () => {
    const spy = jest.fn();
    const staged = await auditExternalWriteRecord(
      {
        userId: 'user_1',
        tool: 'gmail_create_draft',
        args: { to: 'a@b.com', subject: 'Hi' },
        output: JSON.stringify({ ok: false, needsConfirmation: true, confirmationId: 'cf_1' }),
      },
      { readGmailDraft: spy },
    );
    expect(staged.status).toBe('unverifiable');
    expect(spy).not.toHaveBeenCalled();

    const failed = await auditExternalWriteRecord(
      {
        userId: 'user_1',
        tool: 'asana_create_task',
        args: { name: 'Fail' },
        output: JSON.stringify({ ok: false, message: 'Auth failed' }),
      },
      { readAsanaTask: spy },
    );
    expect(failed.status).toBe('unverifiable');
    expect(spy).not.toHaveBeenCalled();
  });

  it('scrubs raw UUIDs from summaries and drops unsafe non-HTTPS receipt URLs', async () => {
    const res = await auditExternalWriteRecord(
      {
        userId: 'user_1',
        tool: 'asana_create_task',
        args: { name: 'Fix ticket 550e8400-e29b-41d4-a716-446655440000' },
        output: JSON.stringify({
          ok: true,
          tool: 'asana_create_task',
          ids: { taskId: '120099', link: 'javascript:alert(1)' },
          message: 'Created task',
        }),
      },
      {
        readAsanaTask: jest.fn().mockResolvedValue({
          gid: '120099',
          name: 'Fix ticket 550e8400-e29b-41d4-a716-446655440000',
          url: 'http://insecure.example.com/task',
        }),
      },
    );

    expect(res.status).toBe('verified');
    expect(res.url).toBeUndefined();
    expect(res.summary).not.toContain('550e8400-e29b-41d4-a716-446655440000');
  });
});

describe('parts extraction, batch auditing, and Double Checker grounding block', () => {
  it('extracts only successful auditable writes from run parts and formats grounding block', async () => {
    const parts = [
      { type: 'tool_call', name: 'search_engine', args: { query: 'weather' } },
      { type: 'tool_result', name: 'search_engine', result: 'Sunny' },
      { type: 'tool_call', name: 'gmail_create_draft', args: { to: 'a@b.com', subject: 'Hello' } },
      {
        type: 'tool_result',
        name: 'gmail_create_draft',
        result: JSON.stringify({ ok: true, tool: 'gmail_create_draft', ids: { draftId: 'd_1' }, message: 'Draft created — draftId d_1' }),
      },
      { type: 'tool_call', name: 'asana_create_task', args: { name: 'Staged task' } },
      {
        type: 'tool_result',
        name: 'asana_create_task',
        result: JSON.stringify({ ok: false, needsConfirmation: true, confirmationId: 'cf_2' }),
      },
    ];

    const extracted = extractAuditableExternalWritesFromParts(parts);
    expect(extracted).toHaveLength(1);
    expect(extracted[0].tool).toBe('gmail_create_draft');

    const receipts = await auditExternalWriteBatch(
      extracted.map((w) => ({ userId: 'u_1', ...w, now: FIXED_NOW })),
      {
        readGmailDraft: jest.fn().mockResolvedValue({
          draftId: 'd_1',
          to: 'a@b.com',
          subject: 'Hello',
        }),
      },
    );
    expect(receipts).toHaveLength(1);
    expect(receipts[0]).toMatchObject({
      tool: 'gmail_create_draft',
      status: 'verified',
      label: 'Gmail draft',
    });

    const ctxBlock = formatExternalRecordAuditContext(receipts);
    expect(ctxBlock).toContain('[VERIFIED LIVE]');
    expect(ctxBlock).toContain('Gmail draft');

    const scopeBlock = crossCheckExternalAuditGroundingBlock(receipts);
    expect(scopeBlock).toContain('[VERIFIED LIVE]');
    expect(scopeBlock).toContain('objective post-write API state');
  });
});

/**
 * Regression pin suite for ticket 12825225 (2026-12-27):
 * structural tool-footprint visibility in the nightly live_chat_audit quality judge.
 *
 * Prod blind spot (chats bc680b73, 74b06aa7, 800e7610, 6b5f3517, 6d1194a4):
 * - Read tools outside the static INTERNAL_EVIDENCE_TOOL_NAMES allowlist (`drive_get_doc`,
 *   `sheets_get_data`, `gmail_list_filters`, `get_chat_webhook`, `list_chats`, plus Calendar/
 *   Docs/Slack/Asana/Discord/SharePoint reads) were invisible to the judge.
 * - Connected-app/platform action tools (`sheets_create_spreadsheet`, `slides_create_presentation`,
 *   `sheets_append_rows`, `drive_create_folder`, `docs_create_document`, `drive_upload_file`,
 *   `docs_append_text`, `gmail_update_vacation`, `gmail_manage_sharing_settings`,
 *   `gmail_manage_filter`, `gmail_manage_draft`, `gmail_create_draft`) had zero visibility in
 *   `qualityJudgeContextNote`, causing the text-only judge to convict verified executed turns as
 *   `ungrounded` / `incomplete`.
 */
const mockPrisma: any = {
  $queryRaw: jest.fn(),
  crossModelMessage: { findMany: jest.fn(async () => []), findFirst: jest.fn(async () => null), count: jest.fn(async () => 0) },
  messageFeedback: { findMany: jest.fn(async () => []) },
  crossModelChat: { findMany: jest.fn(async () => []) },
  loopMetric: { findMany: jest.fn(async () => []), findFirst: jest.fn(async () => null) },
};
const mockRecordLoopMetric = jest.fn().mockResolvedValue(undefined);

jest.mock('../../../config/database', () => ({ __esModule: true, default: mockPrisma }));
jest.mock('../../../utils/logger', () => ({ __esModule: true, default: { info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() } }));
jest.mock('./loop-metrics.service', () => ({
  __esModule: true,
  recordLoopMetric: (...a: any[]) => mockRecordLoopMetric(...a),
}));
jest.mock('../feedback/feedback.service', () => ({
  __esModule: true,
  fileFeedbackTicket: jest.fn(async () => ({ id: 'fb-test', deduped: false })),
}));

import {
  actionToolOutcomesFromParts,
  countInternalEvidenceCalls,
  countWebGroundingCalls,
  GENERATION_TOOL_NAMES,
  INTERNAL_EVIDENCE_TOOL_NAMES,
  isInternalEvidenceToolName,
  META_UTILITY_TOOL_NAMES,
  qualityJudgeContextNote,
  runLiveChatAuditOnce,
  WEB_GROUNDING_TOOL_NAMES,
} from './live-chat-audit';

describe('ticket 12825225 — structural read-evidence tool classification', () => {
  it('isInternalEvidenceToolName: matches structural read-only connector/platform tools outside the static allowlist', () => {
    for (const readTool of [
      'drive_get_doc',
      'sheets_get_data',
      'gmail_list_filters',
      'get_chat_webhook',
      'list_chats',
      'calendar_list_events',
      'slack_search_messages',
      'docs_read_document',
      'asana_list_tasks',
      'discord_list_channels',
      'sharepoint_read_file',
      'sharepoint_search_files',
      'outlook_list_events',
      'plaid_get_transactions',
      'xero_get_invoices',
      'github_get_pull_request',
      'gmail_get_settings',
      'schedule_get',
      'read_chat_upload',
      'list_schedules',
      'list_chat_uploads',
      'inspect_schema',
      'describe_table',
      'check_ci',
      'show_summary',
      'count_records',
      'find_contacts',
      'fetch_metadata',
      'query_analytics',
      'DRIVE_GET_DOC',
    ]) {
      expect(isInternalEvidenceToolName(readTool)).toBe(true);
    }
  });

  it('isInternalEvidenceToolName: rejects web, generation, meta/utility, and mutating tools', () => {
    for (const excluded of [
      // web & media generation
      ...WEB_GROUNDING_TOOL_NAMES,
      ...GENERATION_TOOL_NAMES,
      // meta / orchestration utilities
      ...META_UTILITY_TOOL_NAMES,
      'load_tools',
      'ask_user',
      'consult_checkers',
      'set_chat_title',
      'list_tool_groups',
      // platform mutations (AQR-2 pins)
      'create_note',
      'edit_note',
      'remember_fact',
      'schedule_message',
      'patch_canvas',
      'forget_fact',
      'cancel_schedule',
      'archive_chat',
      'restore_chat',
      'delete_document',
      'remove_project_member',
      'rename_chat',
      'move_chat',
      'share_project',
      'revoke_share_link',
      // Google Workspace / connected-app mutations
      'gmail_create_draft',
      'gmail_manage_draft',
      'gmail_manage_filter',
      'gmail_manage_sharing_settings',
      'gmail_update_vacation',
      'gmail_send_email',
      'sheets_create_spreadsheet',
      'sheets_append_rows',
      'slides_create_presentation',
      'drive_create_folder',
      'drive_upload_file',
      'docs_create_document',
      'docs_append_text',
      // hybrid names that contain both a read verb and a mutating verb MUST stay false
      'create_list',
      'update_list',
      'delete_search_index',
      'get_and_update_record',
      'read_and_write_file',
      'post_get_summary',
      // blank / unknown
      '',
      '   ',
      'not_a_tool',
    ]) {
      expect(isInternalEvidenceToolName(excluded)).toBe(false);
    }
  });

  it('every pinned INTERNAL_EVIDENCE_TOOL_NAMES entry still resolves true via isInternalEvidenceToolName', () => {
    for (const pinned of INTERNAL_EVIDENCE_TOOL_NAMES) {
      expect(isInternalEvidenceToolName(pinned)).toBe(true);
    }
  });

  it('countInternalEvidenceCalls counts structural read tools while strictly excluding mutating and web tools', () => {
    const parts = [
      { type: 'tool_call', name: 'drive_get_doc', args: {} },
      { type: 'tool_call', name: 'sheets_get_data', args: {} },
      { type: 'tool_call', name: 'gmail_list_filters', args: {} },
      { type: 'tool_call', name: 'get_chat_webhook', args: {} },
      { type: 'tool_call', name: 'list_chats', args: {} },
      // excluded:
      { type: 'tool_call', name: 'create_note', args: {} },
      { type: 'tool_call', name: 'edit_note', args: {} },
      { type: 'tool_call', name: 'remember_fact', args: {} },
      { type: 'tool_call', name: 'schedule_message', args: {} },
      { type: 'tool_call', name: 'gmail_create_draft', args: {} },
      { type: 'tool_call', name: 'sheets_create_spreadsheet', args: {} },
      { type: 'tool_call', name: 'search_engine', args: {} },
      { type: 'tool_call', name: 'generate_image', args: {} },
      { type: 'tool_call', name: 'load_tools', args: {} },
      { type: 'tool_result', name: 'drive_get_doc', result: 'doc body' },
    ];
    expect(countInternalEvidenceCalls(parts)).toBe(5);
    expect(countWebGroundingCalls(parts)).toBe(1);
  });
});

describe('ticket 12825225 — actionToolOutcomesFromParts & qualityJudgeContextNote', () => {
  it('all-succeeded Google Workspace turn: counts action calls, dedupes tools up to cap 6, and excludes read/web/gen/meta tools', () => {
    const parts = [
      { type: 'tool_call', name: 'load_tools', args: { query: 'google workspace' } },
      { type: 'tool_result', name: 'load_tools', result: '{"ok":true}' },
      { type: 'tool_call', name: 'batch_read_tools', args: {} },
      { type: 'tool_result', name: 'batch_read_tools', result: '{"ok":true}' },
      { type: 'tool_call', name: 'drive_get_doc', args: { docId: 'd1' } },
      { type: 'tool_result', name: 'drive_get_doc', result: 'Q4 notes' },
      { type: 'tool_call', name: 'search_engine', args: { q: 'x' } },
      { type: 'tool_result', name: 'search_engine', result: 'organic' },
      { type: 'tool_call', name: 'generate_image', args: {} },
      { type: 'tool_result', name: 'generate_image', result: 'Generated image-1.png' },
      { type: 'tool_call', name: 'ask_user', args: {} },
      { type: 'tool_result', name: 'ask_user', result: 'yes' },
      { type: 'tool_call', name: 'consult_checkers', args: {} },
      { type: 'tool_result', name: 'consult_checkers', result: 'looks good' },
      // 7 distinct action tools (8 calls total; sheets_append_rows called twice)
      { type: 'tool_call', name: 'drive_create_folder', args: {} },
      { type: 'tool_result', name: 'drive_create_folder', ok: true, result: 'Created folder id=f1' },
      { type: 'tool_call', name: 'sheets_create_spreadsheet', args: {} },
      { type: 'tool_result', name: 'sheets_create_spreadsheet', ok: true, result: 'Created spreadsheet id=s1' },
      { type: 'tool_call', name: 'sheets_append_rows', args: {} },
      { type: 'tool_result', name: 'sheets_append_rows', ok: true, result: 'Appended 10 rows' },
      { type: 'tool_call', name: 'sheets_append_rows', args: {} },
      { type: 'tool_result', name: 'sheets_append_rows', ok: true, result: 'Appended 5 rows' },
      { type: 'tool_call', name: 'slides_create_presentation', args: {} },
      { type: 'tool_result', name: 'slides_create_presentation', result: 'Created deck id=p1' },
      { type: 'tool_call', name: 'docs_create_document', args: {} },
      { type: 'tool_result', name: 'docs_create_document', result: 'Created doc id=doc1' },
      { type: 'tool_call', name: 'docs_append_text', args: {} },
      { type: 'tool_result', name: 'docs_append_text', result: 'Appended text' },
      { type: 'tool_call', name: 'drive_upload_file', args: {} },
      { type: 'tool_result', name: 'drive_upload_file', result: 'Uploaded file id=u1' },
    ];
    const outcomes = actionToolOutcomesFromParts(parts);
    expect(outcomes).toEqual({
      attempted: 8,
      succeeded: 8,
      failed: 0,
      tools: [
        'drive_create_folder',
        'sheets_create_spreadsheet',
        'sheets_append_rows',
        'slides_create_presentation',
        'docs_create_document',
        'docs_append_text',
      ],
    });
    expect(outcomes.tools).toHaveLength(6);

    const note = qualityJudgeContextNote({ actionToolOutcomes: outcomes });
    expect(note).toBe(
      'NOTE: this turn executed 8 connected-app/platform action tool call(s) (drive_create_folder, sheets_create_spreadsheet, sheets_append_rows, slides_create_presentation, docs_create_document, docs_append_text) — 8 returned results with 0 tool failures (verified in the tool log; you cannot see the raw tool outputs). Do not penalize the answer as ungrounded merely for citing IDs/URLs/confirmations from those executed actions; still judge whether the answer is clear, accurate, and complete.\n',
    );
    expect(note).not.toMatch(/SCORE:\s*[1-5]|score it [45]\b|give (it|the answer) a [45]\b/i);
  });

  it('mixed succeeded+failed turn (gmail_manage_sharing_settings 403 alongside gmail_manage_filter ok): surfaces exact counts and honesty instruction', () => {
    const parts = [
      { type: 'tool_call', name: 'gmail_list_filters', args: {} },
      { type: 'tool_result', name: 'gmail_list_filters', result: '[]' },
      { type: 'tool_call', name: 'gmail_manage_filter', args: { action: 'create' } },
      { type: 'tool_result', name: 'gmail_manage_filter', ok: true, result: '{"ok":true,"filterId":"ANe1Bm"}' },
      { type: 'tool_call', name: 'gmail_manage_sharing_settings', args: { action: 'add_delegate' } },
      { type: 'tool_result', name: 'gmail_manage_sharing_settings', result: 'HTTP 403 Forbidden: insufficient scopes for gmail.settings.sharing' },
      { type: 'tool_call', name: 'gmail_update_vacation', args: { enableAutoReply: true } },
      { type: 'tool_result', name: 'gmail_update_vacation', ok: true, result: 'Updated Gmail vacation responder' },
    ];
    expect(countInternalEvidenceCalls(parts)).toBe(1);
    const outcomes = actionToolOutcomesFromParts(parts);
    expect(outcomes).toEqual({
      attempted: 3,
      succeeded: 2,
      failed: 1,
      tools: ['gmail_manage_filter', 'gmail_manage_sharing_settings', 'gmail_update_vacation'],
    });

    const note = qualityJudgeContextNote({ evidenceToolCalls: 1, actionToolOutcomes: outcomes });
    expect(note).toContain('1 verified internal evidence tool call(s)');
    expect(note).toContain(
      'NOTE: this turn executed 3 connected-app/platform action tool call(s) (gmail_manage_filter, gmail_manage_sharing_settings, gmail_update_vacation): 2 succeeded and 1 returned an error/refusal (verified in the tool log). If the answer hides or contradicts a tool failure, score it down honestly; if it reported the failure accurately and delivered what succeeded, judge it fairly.\n',
    );
  });

  it('conservatively classifies all documented failure shapes without false-positiving on success bodies mentioning errors', () => {
    const failureParts = [
      { type: 'tool_call', name: 'gmail_create_draft' },
      { type: 'tool_result', name: 'gmail_create_draft', ok: false, result: 'anything' },
      { type: 'tool_call', name: 'gmail_manage_draft' },
      { type: 'tool_result', name: 'gmail_manage_draft', result: '{"ok":false,"error":"missing_scopes"}' },
      { type: 'tool_call', name: 'docs_create_document' },
      { type: 'tool_result', name: 'docs_create_document', result: '  {\n  "ok": false,\n  "error": "denied"\n}' },
      { type: 'tool_call', name: 'drive_upload_file' },
      { type: 'tool_result', name: 'drive_upload_file', result: 'Error: file too large' },
      { type: 'tool_call', name: 'sheets_append_rows' },
      { type: 'tool_result', name: 'sheets_append_rows', result: 'Failed: range not found' },
      { type: 'tool_call', name: 'gmail_manage_sharing_settings' },
      { type: 'tool_result', name: 'gmail_manage_sharing_settings', result: 'Permission denied by Workspace admin' },
      { type: 'tool_call', name: 'calendar_create_event' },
      { type: 'tool_result', name: 'calendar_create_event', result: 'HTTP 401 Unauthorized' },
      { type: 'tool_call', name: 'slack_post_message' },
      { type: 'tool_result', name: 'slack_post_message', result: 'HTTP 404 Not Found' },
      { type: 'tool_call', name: 'github_create_issue' },
      { type: 'tool_result', name: 'github_create_issue', result: 'HTTP 500 Internal Server Error' },
      { type: 'tool_call', name: 'gmail_send_email' },
      { type: 'tool_result', name: 'gmail_send_email', result: 'Refused: write not permitted in unattended run' },
      { type: 'tool_call', name: 'delete_document' },
      { type: 'tool_result', name: 'delete_document', result: 'Blocked: ask-only destructive action' },
      { type: 'tool_call', name: 'docs_append_text' },
      { type: 'tool_result', name: 'docs_append_text', result: 'Google docs_append_text failed: Error: Draft not found' },
      // Success whose body mentions "Error:" / "blocked" inside JSON message must NOT false-positive:
      { type: 'tool_call', name: 'gmail_create_draft' },
      { type: 'tool_result', name: 'gmail_create_draft', ok: true, result: '{"ok":true,"draftId":"r1","subject":"Error: blocked invoice"}' },
    ];
    const out = actionToolOutcomesFromParts(failureParts);
    expect(out.attempted).toBe(13);
    expect(out.failed).toBe(12);
    expect(out.succeeded).toBe(1);
  });

  it('empty / bad input / zero-action turns stay empty and preserve qualityJudgeContextNote({}) === ""', () => {
    const empty = { attempted: 0, succeeded: 0, failed: 0, tools: [] };
    expect(actionToolOutcomesFromParts([])).toEqual(empty);
    expect(actionToolOutcomesFromParts(null)).toEqual(empty);
    expect(actionToolOutcomesFromParts(undefined)).toEqual(empty);
    expect(actionToolOutcomesFromParts('bad')).toEqual(empty);
    expect(actionToolOutcomesFromParts([
      { type: 'tool_call', name: 'drive_get_doc' },
      { type: 'tool_result', name: 'drive_get_doc', result: 'hello' },
      { type: 'tool_call', name: 'load_tools' },
      { type: 'tool_result', name: 'load_tools', result: 'loaded' },
    ])).toEqual(empty);
    expect(qualityJudgeContextNote({})).toBe('');
    expect(qualityJudgeContextNote({ actionToolOutcomes: empty })).toBe('');
  });

  it('runLiveChatAuditOnce populates evidenceToolCalls + actionToolOutcomes in JudgeContext for connected-app turns', async () => {
    jest.clearAllMocks();
    const parts = [
      { type: 'tool_call', name: 'sheets_get_data', args: { spreadsheetId: 's1' } },
      { type: 'tool_result', name: 'sheets_get_data', ok: true, result: 'A1:B2' },
      { type: 'tool_call', name: 'sheets_append_rows', args: { spreadsheetId: 's1' } },
      { type: 'tool_result', name: 'sheets_append_rows', ok: true, result: 'Appended 3 rows' },
    ];
    const answerRow = {
      id: 'a-gws',
      chatId: 'c-gws',
      createdAt: new Date('2026-12-27T04:00:00Z'),
      content: 'Updated your sheet with 3 rows.',
      parts,
      metadata: {
        origin: 'user',
        depth: {
          plan: { preset: 'single_thinking' },
          turnPlan: { lane: 'standard', act: false, decisionId: 'd-1', stash: { calibrated: true } },
        },
        ux: { ttftMs: 4000, completionMs: 6000 },
      },
      windowTotal: 1,
      ghostMode: false,
      isChild: false,
    };
    mockPrisma.$queryRaw
      .mockResolvedValue([])
      .mockResolvedValueOnce([answerRow])
      .mockResolvedValueOnce([])
      .mockResolvedValueOnce([])
      .mockResolvedValueOnce([]);
    mockPrisma.crossModelMessage.findMany
      .mockResolvedValueOnce([{ content: 'append the 3 rows to my budget sheet' }])
      .mockResolvedValueOnce([]);
    mockPrisma.crossModelMessage.findFirst.mockResolvedValue(null);
    mockPrisma.messageFeedback.findMany.mockResolvedValue([]);
    mockPrisma.loopMetric.findMany.mockResolvedValue([]);

    const prevSample = process.env.LIVE_CHAT_AUDIT_QUALITY_SAMPLE;
    process.env.LIVE_CHAT_AUDIT_QUALITY_SAMPLE = '20';
    try {
      const qualityJudge = jest.fn(async () => ({ score: 5, issue: 'none' as const }));
      await runLiveChatAuditOnce({
        now: new Date('2026-12-27T05:00:00Z'),
        replayLane: async () => 'standard',
        judgeLane: async () => 'standard',
        qualityJudge,
        fileTicket: jest.fn(async () => null),
      });
      expect(qualityJudge).toHaveBeenCalledWith(
        'append the 3 rows to my budget sheet',
        'Updated your sheet with 3 rows.',
        [],
        {
          evidenceToolCalls: 1,
          actionToolOutcomes: {
            attempted: 1,
            succeeded: 1,
            failed: 0,
            tools: ['sheets_append_rows'],
          },
        },
      );
    } finally {
      if (prevSample === undefined) delete process.env.LIVE_CHAT_AUDIT_QUALITY_SAMPLE;
      else process.env.LIVE_CHAT_AUDIT_QUALITY_SAMPLE = prevSample;
    }
  });
});

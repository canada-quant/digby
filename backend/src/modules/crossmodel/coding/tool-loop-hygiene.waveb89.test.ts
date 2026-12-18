/**
 * Wave B89 — Filtered `list_*` / plural `get_*` empty-search detection &
 * Gmail `resultSizeEstimate: 0` empty-collection parity.
 *
 * Mined from EnterpriseOps 5-shard trajectory audit: `list_drafts` was called
 * 70 times (22 consecutive empty `{"drafts": [], "resultSizeEstimate": 0}`)
 * and `list_files` 12 consecutive empty times with zero hygiene hints because
 * `EMPTY_SEARCH_TOOL_RE` excluded `list_*`. Requiring a non-empty search/filter
 * argument (`q`, `query`, `name`, `filter`, etc.) catches narrow-query thrashing
 * while avoiding false positives on unfiltered `list_*` calls and parent-ID
 * sweeps like `list_comments({ fileId })`.
 */
export {};

import { hasSearchFilterArg, isEmptySearchResult } from './tool-error-detect';
import { ToolLoopHygieneTracker } from './tool-loop-hygiene';

describe('Wave B89 — filtered list / plural get empty-search hygiene', () => {
  it('hasSearchFilterArg distinguishes narrow filter queries from parent-ID or unfiltered list calls', () => {
    expect(hasSearchFilterArg({ userId: 'me', q: 'holiday' })).toBe(true);
    expect(hasSearchFilterArg({ name: 'Payroll' })).toBe(true);
    expect(hasSearchFilterArg({ Filter: 'status eq active' })).toBe(true);
    expect(hasSearchFilterArg({ userId: 'me', includeSpamTrash: true })).toBe(false);
    expect(hasSearchFilterArg({ fileId: 'file_123' })).toBe(false);
    expect(hasSearchFilterArg({ q: '   ' })).toBe(false);
    expect(hasSearchFilterArg({ active: true })).toBe(false);
    expect(hasSearchFilterArg(undefined)).toBe(false);
  });

  it('detects empty MCP envelopes from filtered list_* and plural get_* tools, including bare resultSizeEstimate: 0', () => {
    const emptyDrafts = JSON.stringify({
      content: [{ type: 'text', text: '{"drafts": [], "resultSizeEstimate": 0}' }],
      isError: false,
    });
    const bareGmailEmpty = JSON.stringify({
      content: [{ type: 'text', text: '{"resultSizeEstimate": 0}' }],
      isError: false,
    });
    const nonEmptyDrafts = JSON.stringify({
      content: [{ type: 'text', text: '{"drafts": [{"id": "draft_1"}], "resultSizeEstimate": 1}' }],
      isError: false,
    });
    const emptyTopicDetails = JSON.stringify({
      content: [{ type: 'text', text: '{"success": true, "topic_details": [], "count": 0, "limit": 50}' }],
      isError: false,
    });

    expect(isEmptySearchResult('list_drafts', emptyDrafts, { userId: 'me', q: 'holiday' })).toBe(true);
    expect(isEmptySearchResult('list_messages', bareGmailEmpty, { userId: 'me', q: 'from:nobody' })).toBe(true);
    expect(isEmptySearchResult('gmail_list_messages', bareGmailEmpty, { query: 'invoice' })).toBe(true);
    expect(isEmptySearchResult('get_topic_details', emptyTopicDetails, { name: 'Employee Profile Changes' })).toBe(true);

    // Non-empty result or unfiltered / parent-ID list calls must NOT match
    expect(isEmptySearchResult('list_drafts', nonEmptyDrafts, { userId: 'me', q: 'example.com' })).toBe(false);
    expect(isEmptySearchResult('list_drafts', emptyDrafts, { userId: 'me', includeSpamTrash: true })).toBe(false);
    expect(isEmptySearchResult('list_comments', '{"comments":[]}', { fileId: 'file_1' })).toBe(false);
    expect(isEmptySearchResult('get_topic_details', emptyTopicDetails, { active: true })).toBe(false);
    expect(isEmptySearchResult('create_draft', emptyDrafts, { subject: 'Holiday' })).toBe(false);
  });

  it('ToolLoopHygieneTracker breaks filtered list_drafts query-guessing loops at 3 consecutive empty calls while leaving list_comments({fileId}) sweeps clean', () => {
    const tracker = new ToolLoopHygieneTracker({ emptySearchThreshold: 3 });
    const emptyDrafts = JSON.stringify({
      content: [{ type: 'text', text: '{"drafts": [], "resultSizeEstimate": 0}' }],
      isError: false,
    });

    expect(tracker.observe('list_drafts', { userId: 'me', q: 'holiday' }, emptyDrafts, { ok: true, isReadOnly: true }).hint).toBeNull();
    expect(tracker.observe('list_drafts', { userId: 'me', q: 'alex@example.com' }, emptyDrafts, { ok: true, isReadOnly: true }).hint).toBeNull();
    const third = tracker.observe('list_drafts', { userId: 'me', q: 'Alex' }, emptyDrafts, { ok: true, isReadOnly: true });
    expect(third.emptySearchStreak).toBe(3);
    expect(third.hint).toContain('3 consecutive searches on "list_drafts"');

    // Broad unfiltered call resets the streak cleanly
    const broad = tracker.observe('list_drafts', { userId: 'me' }, '{"drafts":[{"id":"d1"}]}', { ok: true, isReadOnly: true });
    expect(broad.emptySearchStreak).toBe(0);
    expect(broad.hint).toBeNull();

    // Parent-ID sweep across distinct files must NOT trigger empty-search hints
    for (const fileId of ['f1', 'f2', 'f3', 'f4']) {
      const obs = tracker.observe('list_comments', { fileId }, '{"comments":[]}', { ok: true, isReadOnly: true });
      expect(obs.emptySearchStreak).toBe(0);
      expect(obs.hint).toBeNull();
    }
  });
});

/**
 * In-chat Gmail draft card — ticket b6952bd4.
 *
 * OWNER REPORT (2026-12-06): with Gmail connected, drafting saves straight
 * into Gmail's Drafts via the Gmail tools and NO editable card renders in the
 * chat — the owner had to come back and type "please send that draft now".
 * The fix renders a card wired to the REAL draft. This file pins the two pure
 * parsers that turn MCP read text into the card's structured view:
 *   · parseGmailDraftView      — gmail_list_drafts single-draft mode
 *   · parseGmailDraftAttachments — gmail_read_message's attachment block
 * plus the CONTINUATION of the read contract (every field the card edits must
 * round-trip: header lines, blank separator, body with To:-shaped lines).
 *
 * Boundaries mocked per the repo idiom (token-manager pulls config/env,
 * which exits the process at import).
 */

jest.mock('../../../utils/logger', () => ({
  __esModule: true,
  default: { info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() },
}));
jest.mock('../../../utils/log-level', () => ({ __esModule: true, logExternal: jest.fn() }));
jest.mock('./token-manager', () => ({
  __esModule: true,
  getAllValidTokens: jest.fn(async () => []),
  hasGoogleConnected: jest.fn(async () => false),
}));
jest.mock('../pdf-extract', () => ({ __esModule: true, extractPdfText: jest.fn() }));
jest.mock('../../digby/coding/view-image', () => ({ __esModule: true, detectImageMime: jest.fn() }));
jest.mock('axios', () => ({ __esModule: true, default: { post: jest.fn(), get: jest.fn() } }));

import { parseGmailDraftView, parseGmailDraftAttachments } from './google-mcp';

const SINGLE_DRAFT_READ = [
  'Draft ID: r-823491234',
  'Message ID: 18f0abcdef123456',
  'To: someone@example.com',
  'Cc: cc@example.com',
  'Subject: RE: Nvidia Site Survey - Signature Request',
  'Date: Sun, 06 Dec 2026 10:00:00 +0000',
  '',
  'Please find the signed request attached.',
  '',
  'To: someone else — a quoted line INSIDE the body must not confuse the header walk.',
].join('\n');

const READ_MESSAGE = [
  '✏️ [DRAFT — unsent, never delivered]',
  'Subject: RE: Nvidia Site Survey - Signature Request',
  'From: owner@example.com',
  'To: someone@example.com',
  'Date: Sun, 06 Dec 2026 10:00:00 +0000',
  'Message ID: 18f0abcdef123456',
  '',
  'Please find the signed request attached.',
  '',
  '── Attachments (2) ──',
  '• site-survey.pdf (application/pdf, 1.2 MB) — attachmentId: ATTfoo123',
  '• signature.png (image/png, 45 KB) — attachmentId: ATTbar456',
  '(Download with gmail_get_attachment using messageId="18f0abcdef123456" — prefer the FILENAME (e.g. filename="site-survey.pdf"); attachmentIds rotate per fetch and expire within ~2 minutes, so a listed attachmentId only works immediately.)',
  'Thread direction: 2 messages — last from someone@example.com (Dec 6, 2026)',
].join('\n');

describe('parseGmailDraftView — gmail_list_drafts single-draft read → card view', () => {
  it('parses draftId, messageId, to, cc, subject and body', () => {
    const view = parseGmailDraftView(`[Gmail Drafts]\n${SINGLE_DRAFT_READ}`);
    expect(view).not.toBeNull();
    expect(view!.draftId).toBe('r-823491234');
    expect(view!.messageId).toBe('18f0abcdef123456');
    expect(view!.to).toBe('someone@example.com');
    expect(view!.cc).toBe('cc@example.com');
    expect(view!.subject).toBe('RE: Nvidia Site Survey - Signature Request');
    // The body runs to the end, including the quoted To:-shaped line.
    expect(view!.body).toContain('Please find the signed request attached.');
    expect(view!.body).toContain('To: someone else — a quoted line INSIDE the body');
    expect(view!.attachments).toEqual([]);
  });

  it('tolerates a missing Cc, a missing Date, and no [Gmail Drafts] prefix', () => {
    const text = [
      'Draft ID: r-1',
      'Message ID: m-1',
      'To: a@b.c',
      'Subject: S',
      '',
      'Body text.',
    ].join('\n');
    const view = parseGmailDraftView(text);
    expect(view).not.toBeNull();
    expect(view!.cc).toBeUndefined();
    expect(view!.body).toBe('Body text.');
  });

  it('rejects reads with no header/body separator — that text is not a card view', () => {
    const text = ['Draft ID: r-1', 'Message ID: m-1', 'To: a@b.c', 'Subject: S', 'Body without a blank line.'].join('\n');
    expect(parseGmailDraftView(text)).toBeNull();
  });

  it('rejects text with no Draft ID header, or missing To/Subject headers (the read always prints them)', () => {
    expect(parseGmailDraftView('Draft ID: r-1\nTo: a@b.c\nSubject: s\n\nbody')).not.toBeNull();
    // No To/Subject headers at all → not a single-draft read.
    expect(parseGmailDraftView('Draft ID: r-1\n\nbody')).toBeNull();
    expect(parseGmailDraftView('To: a@b.c\n\nbody')).toBeNull();
    expect(parseGmailDraftView('')).toBeNull();
  });

  it('requires a body — an empty body is not a card view (the card edits content)', () => {
    const text = ['Draft ID: r-1', 'Message ID: m-1', 'To: a@b.c', 'Subject: S', '', ''].join('\n');
    expect(parseGmailDraftView(text)).toBeNull();
  });
});

describe('parseGmailDraftAttachments — gmail_read_message attachment block', () => {
  it('parses every row: filename, mimeType, sizeLabel, attachmentId — and STOPS at the hint line', () => {
    const rows = parseGmailDraftAttachments(READ_MESSAGE);
    expect(rows).toHaveLength(2);
    expect(rows[0]).toEqual({
      filename: 'site-survey.pdf',
      mimeType: 'application/pdf',
      sizeLabel: '1.2 MB',
      attachmentId: 'ATTfoo123',
    });
    expect(rows[1]).toEqual({
      filename: 'signature.png',
      mimeType: 'image/png',
      sizeLabel: '45 KB',
      attachmentId: 'ATTbar456',
    });
  });

  it('returns [] when there is no attachment block (a plain draft)', () => {
    expect(parseGmailDraftAttachments('Subject: hi\n\nbody only')).toEqual([]);
  });

  it('falls back to filename-only rows on format drift (a real attachment must never be hidden)', () => {
    const text = ['── Attachments (1) ──', '• odd name.pdf'].join('\n');
    expect(parseGmailDraftAttachments(text)).toEqual([{ filename: 'odd name.pdf' }]);
  });
});

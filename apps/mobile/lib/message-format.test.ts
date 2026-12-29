import assert from 'node:assert/strict';
import test from 'node:test';
import {
  cleanAssistantMarkdown,
  formatDurationMs,
  formatUserBubbleText,
  isBlankFrontierAssistantRow,
  parseMessageAttachments,
  parseMessageSources,
  resolveLinkUrl,
} from './message-format';

test('formatUserBubbleText strips hidden news context and surfaces headline', () => {
  const raw =
    'What are the key implications?\n\nContext from the news (publication date shown):\n"Central bank holds rate" [published: 3 hours ago] — Rate remained steady at 3.25%.';
  assert.deepEqual(formatUserBubbleText(raw), {
    displayText: 'What are the key implications?',
    newsHeadline: 'Central bank holds rate',
  });
  assert.deepEqual(formatUserBubbleText('Plain question'), {
    displayText: 'Plain question',
  });
});

test('cleanAssistantMarkdown converts <br> tags into newlines', () => {
  assert.equal(cleanAssistantMarkdown('Line 1<br>Line 2<br/>Line 3'), 'Line 1\nLine 2\nLine 3');
});

test('resolveLinkUrl resolves relative paths against serverUrl', () => {
  assert.equal(resolveLinkUrl('/digby/notes', 'https://digby.ai/'), 'https://digby.ai/digby/notes');
  assert.equal(resolveLinkUrl('https://example.com/a', 'https://digby.ai'), 'https://example.com/a');
});

test('parseMessageAttachments extracts persisted attachment metadata', () => {
  const chips = parseMessageAttachments({
    attachments: [
      { filename: 'invoice.pdf', mimeType: 'application/pdf', fileId: 'f1' },
      { name: 'photo.jpg', mimeType: 'image/jpeg' },
      { bad: true },
    ],
  });
  assert.deepEqual(chips, [
    { filename: 'invoice.pdf', mimeType: 'application/pdf', type: undefined, fileId: 'f1', uploadId: undefined },
    { filename: 'photo.jpg', mimeType: 'image/jpeg', type: undefined, fileId: undefined, uploadId: undefined },
  ]);
});

test('parseMessageSources extracts deduplicated web sources with hostnames', () => {
  const sources = parseMessageSources([
    { title: 'CBC News', url: 'https://www.cbc.ca/news/canada' },
    { title: 'Duplicate', url: 'https://www.cbc.ca/news/canada' },
    { metadata: { sourceUrl: 'https://docs.expo.dev/versions/latest/' }, name: 'Expo Docs' },
    { title: 'Non-http', url: 'gmail://123/file' },
  ]);
  assert.deepEqual(sources, [
    { title: 'CBC News', url: 'https://www.cbc.ca/news/canada', host: 'cbc.ca' },
    { title: 'Expo Docs', url: 'https://docs.expo.dev/versions/latest/', host: 'docs.expo.dev' },
  ]);
});

test('formatDurationMs formats sub-minute and minute durations cleanly', () => {
  assert.equal(formatDurationMs(300), null);
  assert.equal(formatDurationMs(4200), '4s');
  assert.equal(formatDurationMs(75_000), '1m 15s');
});

// Ticket 89677989 (blank bubble): a truly empty assistant row — no text and
// nothing metadata-derived — is suppressed so it never renders as a blank
// row shell.
test('isBlankFrontierAssistantRow suppresses only truly empty assistant rows', () => {
  const base = { role: 'assistant' as const, text: '' };
  assert.equal(isBlankFrontierAssistantRow(base), true);
  assert.equal(isBlankFrontierAssistantRow({ ...base, text: '   \n ' }), true);
  assert.equal(isBlankFrontierAssistantRow({ ...base, text: undefined as unknown as string }), true);
  // Any renderable affordance keeps the row.
  assert.equal(isBlankFrontierAssistantRow({ ...base, sources: [{ title: 's', url: 'https://x', host: 'x' }] }), false);
  assert.equal(isBlankFrontierAssistantRow({ ...base, followUps: ['More?'] }), false);
  assert.equal(isBlankFrontierAssistantRow({ ...base, escalateChip: { key: 'signin_deeper' } }), false);
  assert.equal(isBlankFrontierAssistantRow({ ...base, pill: { state: 'checked' } }), false);
  assert.equal(isBlankFrontierAssistantRow({ ...base, totalTimeMs: 5000 }), false);
  assert.equal(isBlankFrontierAssistantRow({ role: 'assistant', text: 'Findings: …' }), false);
  // User rows are never blank.
  assert.equal(isBlankFrontierAssistantRow({ role: 'user', text: '' }), false);
});

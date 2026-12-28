import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import {
  parseEmailDraft,
  extractEmailFromParts,
  extractGmailDraftFromParts,
  resolveEmailCardState,
  stripProtocolTags,
} from './email-draft';

describe('email-draft parsers (Gmail real drafts b6952bd4 + legacy [SEND_EMAIL])', () => {
  it('parses quote-aware [SEND_EMAIL] block and strips markup cleanly', () => {
    const raw =
      'Here is your draft:\n\n[SEND_EMAIL to="alice@example.com" subject="Q4 [Final] Plan" cc="bob@example.com"]\nHi Alice,\n\nLet’s meet tomorrow.\n[/SEND_EMAIL]\n\nLet me know if you want changes.';
    const { cleanText, emailDraft } = parseEmailDraft(raw);
    assert.ok(emailDraft);
    assert.equal(emailDraft?.to, 'alice@example.com');
    assert.equal(emailDraft?.subject, 'Q4 [Final] Plan');
    assert.equal(emailDraft?.cc, 'bob@example.com');
    assert.equal(emailDraft?.body, 'Hi Alice,\n\nLet’s meet tomorrow.');
    assert.ok(!cleanText.includes('[SEND_EMAIL'));
    assert.ok(cleanText.includes('Here is your draft:'));
    assert.ok(cleanText.includes('Let me know if you want changes.'));
  });

  it('extracts [SEND_EMAIL] split across multiple text parts', () => {
    const parts = [
      { type: 'text', text: 'Ready to send: [SEND_EMAIL to="a@b.com" subject="Hi"]Hello ' },
      { type: 'text', text: 'world![/SEND_EMAIL]' },
    ];
    const { parts: cleanParts, emailDraft } = extractEmailFromParts(parts);
    assert.equal(emailDraft?.to, 'a@b.com');
    assert.equal(emailDraft?.body, 'Hello world!');
    assert.equal(cleanParts.length, 1);
    assert.equal(cleanParts[0].text, 'Ready to send:');
  });

  it('extracts real Gmail draft from tool_result envelopes (last wins, sent excluded)', () => {
    const draft1 = extractGmailDraftFromParts([
      {
        type: 'tool_result',
        name: 'gmail_create_draft',
        result: JSON.stringify({
          ok: true,
          account: 'Work (paul@company.com)',
          ids: { draftId: 'r111' },
          message: 'Created Gmail draft',
        }),
      },
      {
        type: 'tool_result',
        name: 'gmail_manage_draft',
        result: JSON.stringify({
          ok: true,
          account: 'Work (paul@company.com)',
          ids: { draftId: 'r222' },
          message: 'Updated Gmail draft',
        }),
      },
    ]);
    assert.deepEqual(draft1, { draftId: 'r222', account: 'Work (paul@company.com)' });

    const alreadySent = extractGmailDraftFromParts([
      {
        type: 'tool_result',
        name: 'gmail_create_draft',
        result: JSON.stringify({ ok: true, ids: { draftId: 'r333' }, message: 'Created Gmail draft' }),
      },
      {
        type: 'tool_result',
        name: 'gmail_manage_draft',
        result: JSON.stringify({ ok: true, ids: { draftId: 'r333' }, message: 'Sent Gmail draft r333' }),
      },
    ]);
    assert.equal(alreadySent, null);
  });

  it('derives sent state reactively from persisted metadata.emailSent (ba5cee97)', () => {
    assert.equal(resolveEmailCardState('2026-12-07T10:00:00Z', 'idle'), 'sent');
    assert.equal(resolveEmailCardState(undefined, 'idle'), 'idle');
  });

  it('strips [CANVAS], [FOLLOWUPS], and streaming partial [SEND_EMAIL] tags', () => {
    const live = 'Working on it.\n[SEND_EMAIL to="a@b.com" subject="Halfway';
    assert.equal(stripProtocolTags(live, { streaming: true }), 'Working on it.');
    const done = 'Done.\n[FOLLOWUPS]\n- Next?\n[/FOLLOWUPS]\n[CANVAS title="Doc"]Hi[/CANVAS]';
    assert.equal(stripProtocolTags(done), 'Done.');
  });
});

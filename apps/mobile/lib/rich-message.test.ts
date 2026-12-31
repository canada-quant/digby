import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import {
  normalizeMathDelimiters,
  stripToolMarkupForRender,
  splitHarnessChrome,
  rewriteFileSchemeLinks,
  parseDigbyFileHref,
  isExternalInlineImageUrl,
  isExternalInlineVideoUrl,
  isExternalInlineAudioUrl,
  parseInternalChatLink,
  parsePythonRunResult,
  parseNoteEditResult,
  parseTaskEvent,
  pendingQuestionFromEvent,
  composeMultiSelectAnswer,
  attachCanvasesToMessages,
  upsertCanvasItem,
  parseOwnerInboxNote,
  resolveSourceUrl,
  sanitizeFollowUps,
  reduceBrowserRunCards,
  extractConfirmationSecret,
} from './rich-message';

describe('rich-message helpers (full mobile chat parity)', () => {
  it('normalizes LaTeX delimiters while preserving currency and code blocks', () => {
    const md = 'Price is $5 and $10. Formula \\(E = mc^2\\) and \\[\\frac{a}{b}\\] and `\\(x^2\\)`.';
    const out = normalizeMathDelimiters(md);
    assert.ok(out.includes('$5 and $10'));
    assert.ok(out.includes('$E = mc^2$'));
    assert.ok(out.includes('$$\n\\frac{a}{b}\n$$'));
    assert.ok(out.includes('`\\(x^2\\)`'));
  });

  it('strips leaked tool markup and splits trailing harness verification chrome', () => {
    const stripped = stripToolMarkupForRender('Answer<tool_call>{"name":"x"}</tool_call> here.');
    assert.equal(stripped, 'Answer here.');
    const split = splitHarnessChrome('Final report.\n\n[HARNESS EVIDENCE GUARD]\nVerified 2/2');
    assert.equal(split.body, 'Final report.');
    assert.ok(split.verification?.includes('HARNESS EVIDENCE GUARD'));

    const sup = splitHarnessChrome(
      'Fleet update: all green.\n\nReceipts: chat 8f102b58, msg c98b9b24, sched 44517a35 (receipt ea7aad78), oq oq_7d2512ae.'
    );
    assert.equal(sup.body, 'Fleet update: all green.');
    assert.ok(sup.verification?.startsWith('Receipts: chat 8f102b58'));

    const normal = 'Checklist:\n\nReceipts: keep paper receipts for 7 years.';
    assert.deepEqual(splitHarnessChrome(normal), { body: normal, verification: null });
  });

  it('rewrites file:<uuid> links and classifies Digby file/image/audio/video/chat/note links', () => {
    const id = '11111111-2222-3333-4444-555555555555';
    assert.equal(
      rewriteFileSchemeLinks(`[Report](file:${id})`),
      `[Report](/api/digby/generated-files/${id}/download)`
    );
    const pdf = parseDigbyFileHref(`/api/digby/generated-files/${id}/download`, 'report.pdf');
    assert.equal(pdf?.kind, 'file');
    const mp3 = parseDigbyFileHref(`/api/digby/files/${id}/inline`, 'voice-note.mp3');
    assert.equal(mp3?.kind, 'audio');
    assert.equal(mp3?.ambiguousInline, undefined);
    const mp4 = parseDigbyFileHref(`/api/digby/generated-files/${id}/inline`, 'demo.mp4');
    assert.equal(mp4?.kind, 'video');
    assert.equal(mp4?.ambiguousInline, undefined);
    const png = parseDigbyFileHref(`/api/digby/generated-files/${id}/inline`, 'plot.png');
    assert.equal(png?.kind, 'image');
    assert.equal(png?.ambiguousInline, undefined);
    const ambiguous = parseDigbyFileHref(`/api/digby/generated-files/${id}/inline`, 'Watch clip');
    assert.equal(ambiguous?.ambiguousInline, true);

    assert.equal(isExternalInlineImageUrl('https://cdn.example.com/a.webp'), true);
    assert.equal(isExternalInlineVideoUrl('https://cdn.example.com/demo.mp4?v=1'), true);
    assert.equal(isExternalInlineAudioUrl('https://cdn.example.com/note.m4a'), true);
    assert.equal(isExternalInlineVideoUrl('https://cdn.example.com/doc.pdf'), false);

    assert.deepEqual(parseInternalChatLink(`/?chatId=${id}`), { kind: 'chat', chatId: id });
    assert.deepEqual(parseInternalChatLink(`/notes?note=${id}`), { kind: 'note', noteId: id });
    assert.deepEqual(parseInternalChatLink('#ref:goal:a1b2c3d4'), {
      kind: 'entity_ref',
      refKind: 'goal',
      refId: 'a1b2c3d4',
    });
  });

  it('parses run_python output including saved files, stdout, and stderr', () => {
    const id = '11111111-2222-3333-4444-555555555555';
    const raw = [
      'Python finished — exit code 0 · 1.4 s.',
      `- chart.png (png, 42.1 KB, shown inline) · File id ${id} · /api/digby/generated-files/${id}/download`,
      `- summary.csv (csv, 2.3 KB) · File id ${id} · /api/digby/generated-files/${id}/download`,
      '--- stdout (12 chars) ---',
      'hello world!',
    ].join('\n');
    const parsed = parsePythonRunResult(raw);
    assert.equal(parsed.status, 'ok');
    assert.equal(parsed.elapsed, '1.4 s');
    assert.equal(parsed.files.length, 2);
    assert.equal(parsed.files[0].inline, true);
    assert.equal(parsed.files[1].inline, false);
    assert.equal(parsed.stdout?.text, 'hello world!');
  });

  it('parses edit_note unified diff results', () => {
    const id = 'aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee';
    const parsed = parseNoteEditResult(
      `Edited note "Packing list" · id ${id} · now version 3 (+1/-1 lines). Saved as a revision.\n@@ -1,2 +1,2 @@\n-Old item\n+Passport`
    );
    assert.ok(parsed);
    assert.equal(parsed?.title, 'Packing list');
    assert.equal(parsed?.version, 3);
    assert.equal(parsed?.diff.length, 3);
    assert.equal(parsed?.diff[2].type, 'add');
  });

  it('parses ask_user multi-select events and composes answers cleanly', () => {
    const q = pendingQuestionFromEvent({
      questionId: 'q1',
      question: 'Pick styles',
      options: ['Minimal', 'Warm', 'Bold'],
      multiSelect: true,
    });
    assert.equal(q?.multiSelect, true);
    const ans = composeMultiSelectAnswer(q!.options, new Set(['Minimal', 'Bold']), 'keep dark mode');
    assert.equal(ans, 'Minimal, Bold — keep dark mode');
  });

  it('attaches canvases to assistant messages and upserts live canvas updates in place', () => {
    const { canvases } = upsertCanvasItem([], { id: 'c1', title: 'Spec', type: 'document', content: '# v1', version: 1, createdAt: '2026-12-07T10:00:00Z' }, 'fallback');
    const { canvases: updated } = upsertCanvasItem(canvases, { id: 'c1', content: '# v2', version: 2, updatedAt: '2026-12-07T10:01:00Z' }, 'fallback');
    assert.equal(updated.length, 1);
    assert.equal(updated[0].version, 2);

    const attached = attachCanvasesToMessages(
      [{ id: 'm1', key: 'm1', role: 'assistant', timestamp: '2026-12-07T10:00:05Z', text: 'Created Spec' }],
      updated
    );
    assert.equal(attached.get('m1')?.length, 1);
  });

  it('parses task cards, owner inbox notes, browser cards, source redirects, followups, and secrets', () => {
    const task = parseTaskEvent({
      taskId: 't1',
      title: 'Deep audit',
      status: 'running',
      note: 'Checking inbox',
      chatId: 'parent-chat',
      childChatId: 'child-chat',
      updates: [{ at: 'now', summary: 'Step 1 summary' }],
    });
    assert.equal(task?.title, 'Deep audit');
    assert.equal(task?.note, 'Checking inbox');
    assert.equal(task?.summary, 'Checking inbox');
    assert.equal(task?.childChatId, 'child-chat');
    assert.equal(task?.updates?.[0]?.text, 'Step 1 summary');

    const inbox = parseOwnerInboxNote('[Owner inbox]\nQuestion: Ship now?\nAnswer: Yes');
    assert.equal(inbox?.answer, 'Yes');

    assert.equal(resolveSourceUrl('https://www.google.com/url?q=https%3A%2F%2Fexample.com%2Fdocs'), 'https://example.com/docs');
    assert.deepEqual(sanitizeFollowUps(['Would you like me to draft the reply?', 'Check calendar']), [
      'Draft the reply',
      'Check calendar',
    ]);

    const br = reduceBrowserRunCards({ savedLogin: null, credential: null }, {
      action: 'saved_login_confirm',
      confirmationId: 'conf1',
      host: 'github.com',
      username: 'paul',
    });
    assert.equal(br.savedLogin?.host, 'github.com');

    const sec = extractConfirmationSecret(JSON.stringify({ secret: { label: 'Webhook secret', value: 'whsec_123' } }));
    assert.equal(sec?.value, 'whsec_123');
  });

  it('peels Wave B77 trailing (KPI of record — …) and trailing WAKE: no-op trailers while keeping standalone WAKE: no-op intact', () => {
    const withKpi = [
      'Batch is clean and staged.',
      '',
      '(KPI of record — translation_violations: 0 rows — receipt 80606402, 2d ago)',
      '',
      'ACTIONS TAKEN (harness):\n- send_chat_message → chat bb35ae5a · receipt 7bb9f2b2',
    ].join('\n');
    const r1 = splitHarnessChrome(withKpi);
    assert.equal(r1.body, 'Batch is clean and staged.');
    assert.ok(r1.verification?.includes('KPI of record'));
    assert.ok(r1.verification?.includes('ACTIONS TAKEN (harness):'));

    const withWake = 'Red check on main is fixed.\n\nWAKE: no-op — nothing moved since the previous wake';
    const r2 = splitHarnessChrome(withWake);
    assert.equal(r2.body, 'Red check on main is fixed.');
    assert.ok(r2.verification?.includes('WAKE: no-op'));

    const standalone = 'WAKE: no-op — nothing moved since the previous wake';
    const r3 = splitHarnessChrome(standalone);
    assert.equal(r3.body, standalone);
    assert.equal(r3.verification, null);
  });
});

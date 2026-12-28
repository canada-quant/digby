/// <reference types="node" />
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import {
  MAX_SHARE_ATTACHMENT_BYTES,
  buildSharedMessagePrompt,
  checkPendingShareHandoff,
  deriveSideChatTitle,
  formatAttachmentBytes,
  hasShareContent,
  normalizeAndroidShareIntent,
  normalizeSharePayload,
  parseShareDeepLink,
  parseShareSearchParams,
  sanitizeSharedExternalUrl,
  validateShareAttachment,
} from './share-intake';

describe('share-intake external URL validation', () => {
  it('accepts clean https and http URLs', () => {
    assert.deepEqual(sanitizeSharedExternalUrl('https://example.com/article?id=42'), {
      ok: true,
      url: 'https://example.com/article?id=42',
    });
    assert.deepEqual(sanitizeSharedExternalUrl('http://news.example.org/post'), {
      ok: true,
      url: 'http://news.example.org/post',
    });
  });

  it('rejects dangerous schemes and credentialed URLs', () => {
    for (const bad of [
      'javascript:alert(1)',
      'JAVASCRIPT:void(0)',
      'data:text/html,<script>alert(1)</script>',
      'file:///etc/passwd',
      'vbscript:msgbox(1)',
      'blob:https://example.com/123',
      'intent://scan/#Intent;end',
      'https://user:pass@example.com/secret',
      'not a url',
    ]) {
      const res = sanitizeSharedExternalUrl(bad);
      assert.equal(res.ok, false, `expected rejection for ${bad}`);
    }
  });
});

describe('share-intake local attachment validation', () => {
  it('accepts valid file:// and content:// images and PDFs within 20 MB', () => {
    const img = validateShareAttachment({
      uri: 'content://media/external/images/media/1024',
      mimeType: 'image/jpeg',
      filename: 'receipt.jpg',
      sizeBytes: 256_000,
    });
    assert.equal(img.ok, true);
    if (img.ok) {
      assert.equal(img.attachment.kind, 'image');
      assert.equal(img.attachment.mimeType, 'image/jpeg');
      assert.equal(img.attachment.filename, 'receipt.jpg');
    }

    const pdf = validateShareAttachment({
      uri: 'file:///var/mobile/Containers/Shared/AppGroup/invoice.pdf',
      mimeType: 'application/pdf',
      sizeBytes: 1_200_000,
    });
    assert.equal(pdf.ok, true);
    if (pdf.ok) {
      assert.equal(pdf.attachment.kind, 'pdf');
      assert.equal(pdf.attachment.filename, 'invoice.pdf');
    }

    const inferred = validateShareAttachment({
      uri: 'content://com.android.providers.downloads.documents/document/77',
      mimeType: 'application/octet-stream',
      filename: 'report.PDF',
    });
    assert.equal(inferred.ok, true);
    if (inferred.ok) {
      assert.equal(inferred.attachment.mimeType, 'application/pdf');
      assert.equal(inferred.attachment.kind, 'pdf');
    }
  });

  it('rejects remote URIs, path traversal, dangerous MIME types, and oversized files', () => {
    assert.deepEqual(
      validateShareAttachment({ uri: 'https://example.com/pic.png', mimeType: 'image/png' }),
      { ok: false, reason: 'unsafe_attachment_uri' }
    );
    assert.deepEqual(
      validateShareAttachment({ uri: 'javascript:alert(1)', mimeType: 'image/png' }),
      { ok: false, reason: 'unsafe_attachment_uri' }
    );
    assert.deepEqual(
      validateShareAttachment({ uri: 'file:///var/mobile/../../etc/passwd', mimeType: 'application/pdf' }),
      { ok: false, reason: 'unsafe_attachment_uri' }
    );
    assert.deepEqual(
      validateShareAttachment({ uri: 'file:///tmp/%2e%2e/secret.pdf', mimeType: 'application/pdf' }),
      { ok: false, reason: 'unsafe_attachment_uri' }
    );
    assert.deepEqual(
      validateShareAttachment({ uri: 'content://downloads/payload.apk', mimeType: 'application/vnd.android.package-archive' }),
      { ok: false, reason: 'unsupported_attachment_type' }
    );
    assert.deepEqual(
      validateShareAttachment({ uri: 'file:///tmp/page.html', mimeType: 'text/html' }),
      { ok: false, reason: 'unsupported_attachment_type' }
    );
    assert.deepEqual(
      validateShareAttachment({
        uri: 'file:///tmp/huge.pdf',
        mimeType: 'application/pdf',
        sizeBytes: MAX_SHARE_ATTACHMENT_BYTES + 1,
      }),
      { ok: false, reason: 'attachment_too_large' }
    );
    assert.deepEqual(
      validateShareAttachment({ uri: 'file:///tmp/bad.jpg', mimeType: 'image/jpeg', sizeBytes: -5 }),
      { ok: false, reason: 'invalid_attachment_size' }
    );
  });
});

describe('share-intake payload normalization (deep link, Android ACTION_SEND, iOS handoff)', () => {
  it('parses digby://share deep links and strips unsafe URL params', () => {
    const good = parseShareDeepLink(
      'digby://share?url=https%3A%2F%2Fexample.com%2Fdocs&title=Release+Notes&text=Check+section+2'
    );
    assert.ok(good);
    assert.equal(good.url, 'https://example.com/docs');
    assert.equal(good.title, 'Release Notes');
    assert.equal(good.text, 'Check section 2');
    assert.deepEqual(good.rejectedReasons, []);

    const bad = parseShareDeepLink('digby://share?url=javascript%3Aalert(1)&text=Safe+note');
    assert.ok(bad);
    assert.equal(bad.url, undefined);
    assert.equal(bad.text, 'Safe note');
    assert.deepEqual(bad.rejectedReasons, ['unsafe_url']);

    assert.equal(parseShareDeepLink('digby://share/nested?url=https://example.com'), null);
    assert.equal(parseShareDeepLink('https://digby.ai/share?url=https://example.com'), null);
  });

  it('extracts URLs from Android ACTION_SEND EXTRA_TEXT without duplicating pure-URL text', () => {
    const pureUrl = normalizeAndroidShareIntent({
      action: 'android.intent.action.SEND',
      type: 'text/plain',
      subject: 'Quarterly Report',
      text: 'https://example.com/q4-report',
    });
    assert.ok(pureUrl);
    assert.equal(pureUrl.url, 'https://example.com/q4-report');
    assert.equal(pureUrl.title, 'Quarterly Report');
    assert.equal(pureUrl.text, undefined);
    assert.equal(pureUrl.source, 'android-intent');

    const withCommentary = normalizeAndroidShareIntent({
      action: 'android.intent.action.SEND',
      type: 'text/plain',
      text: 'Look at this benchmark: https://example.com/bench (pretty fast)',
    });
    assert.ok(withCommentary);
    assert.equal(withCommentary.url, 'https://example.com/bench');
    assert.equal(withCommentary.text, 'Look at this benchmark: https://example.com/bench (pretty fast)');

    const dangerousStandalone = normalizeAndroidShareIntent({
      action: 'android.intent.action.SEND',
      type: 'text/plain',
      text: 'file:///etc/hosts',
    });
    assert.ok(dangerousStandalone);
    assert.equal(dangerousStandalone.url, undefined);
    assert.equal(dangerousStandalone.text, undefined);
    assert.equal(hasShareContent(dangerousStandalone), false);
    assert.deepEqual(dangerousStandalone.rejectedReasons, ['unsafe_url']);
  });

  it('handles Android ACTION_SEND photo and PDF streams and caps at 4 attachments', () => {
    const pdfIntent = normalizeAndroidShareIntent({
      action: 'android.intent.action.SEND',
      type: 'application/pdf',
      streamUri: 'content://com.google.android.apps.docs/file/99',
      streamName: 'contract.pdf',
      streamSize: 512_000,
    });
    assert.ok(pdfIntent);
    assert.equal(pdfIntent.attachments.length, 1);
    assert.equal(pdfIntent.attachments[0].kind, 'pdf');
    assert.equal(pdfIntent.attachments[0].filename, 'contract.pdf');

    const many = normalizeSharePayload({
      attachments: [1, 2, 3, 4, 5].map((n) => ({
        uri: `file:///tmp/photo-${n}.jpg`,
        mimeType: 'image/jpeg',
        filename: `photo-${n}.jpg`,
      })),
    });
    assert.equal(many.attachments.length, 4);
    assert.ok(many.rejectedReasons.includes('too_many_attachments'));
  });

  it('validates iOS App Group handoff freshness and matching id', () => {
    const now = 1_750_000_000_000;
    const freshJson = JSON.stringify({
      id: 'share-123',
      createdAt: Math.floor((now - 5_000) / 1000), // Swift writes seconds
      url: 'https://example.com/ios',
      title: 'Shared from Safari',
    });
    const ok = checkPendingShareHandoff(freshJson, 'share-123', now);
    assert.equal(ok.ok, true);
    if (ok.ok) {
      assert.equal(ok.payload.url, 'https://example.com/ios');
      assert.equal(ok.payload.source, 'ios-handoff');
    }

    assert.deepEqual(checkPendingShareHandoff(freshJson, 'wrong-id', now), { ok: false, reason: 'missing' });

    const staleJson = JSON.stringify({
      id: 'share-old',
      createdAt: now - 5 * 60 * 1000,
      url: 'https://example.com/old',
    });
    assert.deepEqual(checkPendingShareHandoff(staleJson, 'share-old', now), { ok: false, reason: 'expired' });
  });

  it('builds clean prompts, derives concise side chat titles, and formats byte sizes', () => {
    const payload = parseShareSearchParams({
      url: 'https://www.example.com/guides/mobile',
      title: 'Mobile Guide',
      text: 'Important excerpt',
    });
    const prompt = buildSharedMessagePrompt(payload, 'Summarize this');
    assert.equal(prompt, 'Summarize this\n\nMobile Guide\n\nhttps://www.example.com/guides/mobile\n\nImportant excerpt');
    assert.equal(deriveSideChatTitle(payload, 'Summarize this'), 'Mobile Guide');

    const urlOnly = parseShareSearchParams({ url: 'https://www.digby.ai/docs' });
    assert.equal(deriveSideChatTitle(urlOnly), 'digby.ai');

    assert.equal(formatAttachmentBytes(512), '512 B');
    assert.equal(formatAttachmentBytes(42 * 1024), '42 KB');
    assert.equal(formatAttachmentBytes(3.5 * 1024 * 1024), '3.5 MB');
  });
});

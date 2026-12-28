import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import {
  appendQueryToken,
  classifyMediaMime,
  ensureFileExtension,
  extForMime,
  hasKnownFileExtension,
  isGeneratedFilesInlineUrl,
  isIosUnsupportedAudio,
  isIosUnsupportedVideo,
  mimeForFilename,
  parseContentDispositionFilename,
  parseDataUri,
  resolveAbsoluteApiUrl,
  urlSafeCacheFilename,
} from './media-helpers';

describe('media-helpers (video/photo/audio MIME, extensions, URL-safe cache names)', () => {
  it('maps MIME types to canonical extensions and classifies media kinds cleanly', () => {
    assert.equal(extForMime('video/mp4'), 'mp4');
    assert.equal(extForMime('video/quicktime'), 'mov');
    assert.equal(extForMime('audio/mpeg; charset=binary'), 'mp3');
    assert.equal(extForMime('image/jpeg'), 'jpg');
    assert.equal(extForMime('application/pdf'), 'pdf');

    assert.equal(classifyMediaMime('image/png'), 'image');
    assert.equal(classifyMediaMime('image/svg+xml'), 'file');
    assert.equal(classifyMediaMime('video/mp4; codecs="avc1"'), 'video');
    assert.equal(classifyMediaMime('audio/wav'), 'audio');
    assert.equal(classifyMediaMime('application/pdf'), 'file');

    assert.equal(mimeForFilename('report.pdf'), 'application/pdf');
    assert.equal(mimeForFilename('clip.MP4'), 'video/mp4');
    assert.equal(mimeForFilename('voice.m4a'), 'audio/mp4');
    assert.equal(mimeForFilename('unknown'), 'application/octet-stream');
  });

  it('guarantees real file extensions on extensionless generated titles and versioned names', () => {
    assert.equal(
      ensureFileExtension('Generated · "cinematic fox"', { mimeType: 'video/mp4', fallbackExt: 'mp4' }),
      'Generated · _cinematic fox_.mp4'
    );
    assert.equal(
      ensureFileExtension('Quarterly summary v1.2', { mimeType: 'application/pdf' }),
      'Quarterly summary v1.2.pdf'
    );
    assert.equal(ensureFileExtension('already-named.png', { fallbackExt: 'jpg' }), 'already-named.png');
    assert.equal(hasKnownFileExtension('report v2.0'), false);
    assert.equal(hasKnownFileExtension('report v2.0.pdf'), true);
  });

  it('produces ASCII URL-safe cache filenames for iOS NSURL/AVPlayer', () => {
    const safe = urlSafeCacheFilename('Generated · "fox & hound"', {
      mimeType: 'video/mp4',
      fallbackExt: 'mp4',
      cacheKey: '11111111-2222-3333-4444-555555555555',
    });
    assert.match(safe, /^[a-zA-Z0-9._-]+\.mp4$/);
    assert.ok(safe.startsWith('11111111-222-'));
    assert.ok(!safe.includes(' '));
    assert.ok(!safe.includes('·'));
    assert.ok(!safe.includes('"'));
  });

  it('detects iOS-unsupported WebM/Ogg/Opus codecs while allowing native iOS formats', () => {
    assert.equal(isIosUnsupportedVideo({ mimeType: 'video/webm' }), true);
    assert.equal(isIosUnsupportedVideo({ filename: 'demo.webm' }), true);
    assert.equal(isIosUnsupportedVideo({ mimeType: 'video/mp4', filename: 'demo.mp4' }), false);
    assert.equal(isIosUnsupportedVideo({ mimeType: 'video/quicktime', filename: 'clip.mov' }), false);

    assert.equal(isIosUnsupportedAudio({ mimeType: 'audio/ogg' }), true);
    assert.equal(isIosUnsupportedAudio({ filename: 'note.opus' }), true);
    assert.equal(isIosUnsupportedAudio({ mimeType: 'audio/mpeg', filename: 'voice.mp3' }), false);
    assert.equal(isIosUnsupportedAudio({ mimeType: 'audio/wav', filename: 'tts.wav' }), false);
    assert.equal(isIosUnsupportedAudio({ mimeType: 'audio/mp4', filename: 'memo.m4a' }), false);
  });

  it('parses Content-Disposition filenames, query tokens, generated-files URLs, and data URIs', () => {
    assert.equal(parseContentDispositionFilename('attachment; filename="clip.mp4"'), 'clip.mp4');
    assert.equal(
      parseContentDispositionFilename("inline; filename*=UTF-8''my%20voice%20note.mp3"),
      'my voice note.mp3'
    );
    assert.equal(
      resolveAbsoluteApiUrl('/api/digby/generated-files/abc/inline', 'https://digby.ai/'),
      'https://digby.ai/api/digby/generated-files/abc/inline'
    );
    assert.equal(
      appendQueryToken('https://digby.ai/api/digby/generated-files/abc/inline', 'jwt+123'),
      'https://digby.ai/api/digby/generated-files/abc/inline?token=jwt%2B123'
    );
    assert.equal(
      appendQueryToken('https://digby.ai/path?a=1&token=old', 'fresh'),
      'https://digby.ai/path?a=1&token=fresh'
    );
    const id = '11111111-2222-3333-4444-555555555555';
    assert.equal(isGeneratedFilesInlineUrl(`/api/digby/generated-files/${id}/inline`), true);
    assert.equal(isGeneratedFilesInlineUrl(`/api/digby/generated-files/${id}/inline`), true);
    assert.equal(isGeneratedFilesInlineUrl(`/api/digby/files/${id}/inline`), false);
    assert.equal(isGeneratedFilesInlineUrl(`/api/digby/generated-files/${id}/download`), false);

    assert.deepEqual(parseDataUri('data:image/png;base64,iVBORw0KGgo='), {
      mimeType: 'image/png',
      base64: 'iVBORw0KGgo=',
    });
    assert.equal(parseDataUri('https://example.com/a.png'), null);
  });
});

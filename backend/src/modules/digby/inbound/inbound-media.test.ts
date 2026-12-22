/**
 * Tests for universal inbound voice memo media downloader, SHA-256 dedupe,
 * ASR transcription pipeline, channel enrichers, and optional Auto-TTS helper.
 */
jest.mock('../../../utils/logger', () => ({
  __esModule: true,
  default: { info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() },
}));

import {
  dedupeAudioBuffers,
  downloadAuthenticatedMedia,
  downloadDiscordAttachment,
  downloadSlackPrivateFile,
  downloadWhatsAppMedia,
  isAudioAttachment,
  mergeVoiceTranscriptIntoText,
  prepareTextForChannelTts,
  synthesizeChannelVoiceReply,
  transcribeInboundAudioAttachments,
} from './inbound-media';
import { enrichWhatsAppInboundMedia } from './channels/whatsapp';
import { enrichSlackInboundMedia } from './channels/slack';
import { enrichDiscordInboundMedia } from './channels/discord';
import type { InboundMessage } from './inbound.types';

const SAMPLE_OGG_A = Buffer.from('OggS\x00\x02audio-clip-alpha');
const SAMPLE_OGG_B = Buffer.from('OggS\x00\x02audio-clip-beta');

describe('isAudioAttachment & dedupeAudioBuffers', () => {
  it('identifies audio MIME types and voice-memo file extensions', () => {
    expect(isAudioAttachment({ filename: 'voice.ogg', contentType: 'audio/ogg; codecs=opus' })).toBe(true);
    expect(isAudioAttachment({ filename: 'memo.m4a', contentType: 'application/octet-stream' })).toBe(true);
    expect(isAudioAttachment({ filename: 'photo.jpg', contentType: 'image/jpeg' })).toBe(false);
    expect(isAudioAttachment({ filename: 'report.pdf', contentType: 'application/pdf' })).toBe(false);
  });

  it('deduplicates identical audio buffers by SHA-256 preserving first-seen order', () => {
    const out = dedupeAudioBuffers([
      { filename: 'a1.ogg', buffer: SAMPLE_OGG_A },
      { filename: 'empty.ogg', buffer: Buffer.alloc(0) },
      { filename: 'a2.ogg', buffer: Buffer.from(SAMPLE_OGG_A) },
      { filename: 'b1.ogg', buffer: SAMPLE_OGG_B },
    ]);
    expect(out.map((x) => x.filename)).toEqual(['a1.ogg', 'b1.ogg']);
    expect(out[0].sha256).toHaveLength(64);
    expect(out[0].sha256).not.toBe(out[1].sha256);
  });
});

describe('downloadAuthenticatedMedia (SSRF + byte cap + auth header safety)', () => {
  it('refuses private/loopback/metadata/non-http URLs via safe-fetch before any HTTP call', async () => {
    const httpGet = jest.fn();
    for (const badUrl of [
      'http://127.0.0.1/secret',
      'http://169.254.169.254/latest/meta-data/',
      'http://localhost/audio.ogg',
      'file:///etc/passwd',
      'https://cdn.example.com:8443/audio.ogg',
    ]) {
      const res = await downloadAuthenticatedMedia({ url: badUrl, httpGet });
      expect(res.ok).toBe(false);
      if (!res.ok) expect(res.reason).toBe('blocked_ssrf');
    }
    expect(httpGet).not.toHaveBeenCalled();
  });

  it('refuses DNS-resolved private addresses', async () => {
    const httpGet = jest.fn();
    const res = await downloadAuthenticatedMedia({
      url: 'https://rebind.example.test/voice.ogg',
      resolveVerdict: async () => ({ reason: 'resolved to 10.0.0.5', kind: 'non-public' }),
      httpGet,
    });
    expect(res.ok).toBe(false);
    if (!res.ok) expect(res.reason).toBe('blocked_ssrf');
    expect(httpGet).not.toHaveBeenCalled();
  });

  it('enforces maxBytes on declaredSize, content-length, and downloaded body', async () => {
    const declared = await downloadAuthenticatedMedia({
      url: 'https://files.slack.com/files-pri/T1-F1/download/voice.m4a',
      maxBytes: 100,
      declaredSize: 500,
      resolveVerdict: async () => null,
      httpGet: jest.fn(),
    });
    expect(declared.ok).toBe(false);
    if (!declared.ok) expect(declared.reason).toBe('too_large');

    const bodyTooBig = await downloadAuthenticatedMedia({
      url: 'https://files.slack.com/files-pri/T1-F1/download/voice.m4a',
      maxBytes: 10,
      resolveVerdict: async () => null,
      httpGet: async () => ({ data: Buffer.alloc(32), status: 200, headers: { 'content-type': 'audio/mp4' } }),
    });
    expect(bodyTooBig.ok).toBe(false);
    if (!bodyTooBig.ok) expect(bodyTooBig.reason).toBe('too_large');
  });

  it('downloads public authenticated media and strips Authorization on cross-origin redirect', async () => {
    let capturedBeforeRedirect: ((opts: any) => void) | undefined;
    const res = await downloadAuthenticatedMedia({
      url: 'https://files.slack.com/files-pri/T1-F1/download/memo.ogg',
      authHeader: 'Bearer xoxb-secret',
      resolveVerdict: async () => null,
      httpGet: async (_u, cfg: any) => {
        capturedBeforeRedirect = cfg.beforeRedirect;
        expect(cfg.headers.Authorization).toBe('Bearer xoxb-secret');
        return { data: SAMPLE_OGG_A, status: 200, headers: { 'content-type': 'audio/ogg; codecs=opus' } };
      },
    });
    expect(res.ok).toBe(true);
    if (res.ok) {
      expect(res.buffer.equals(SAMPLE_OGG_A)).toBe(true);
      expect(res.contentType).toBe('audio/ogg');
    }
    // Cross-origin redirect drops Authorization header
    const redirectOpts: any = {
      protocol: 'https:',
      hostname: 'other-cdn.example.com',
      path: '/blob',
      headers: { Authorization: 'Bearer xoxb-secret', Accept: 'audio/*' },
    };
    capturedBeforeRedirect?.(redirectOpts);
    expect(redirectOpts.headers.Authorization).toBeUndefined();
    expect(redirectOpts.headers.Accept).toBe('audio/*');
  });
});

describe('Provider media downloaders & unified transcription pipeline', () => {
  it('WhatsApp: resolves Graph media URL, downloads with Bearer auth, dedupes duplicates, and transcribes once', async () => {
    const transcribeAudio = jest.fn(async () => 'Check the Vancouver deployment.');
    const downloadMedia = jest.fn(async (opts) => {
      expect(opts.authHeader).toBe('Bearer wa-token');
      return { ok: true as const, buffer: SAMPLE_OGG_A, contentType: 'audio/ogg', sizeBytes: SAMPLE_OGG_A.length, finalUrl: opts.url };
    });
    const fetchWhatsAppMeta = jest.fn(async (mediaId: string) => ({
      url: `https://lookaside.fbsbx.com/whatsapp_business/attachments/?mid=${mediaId}`,
      mime_type: 'audio/ogg',
      file_size: SAMPLE_OGG_A.length,
    }));

    const out = await transcribeInboundAudioAttachments({
      channel: 'whatsapp',
      authToken: 'wa-token',
      attachments: [
        { filename: 'voice1.ogg', contentType: 'audio/ogg', providerId: 'm1' },
        { filename: 'voice2.ogg', contentType: 'audio/ogg', providerId: 'm2' }, // same bytes → deduped
      ],
      deps: { fetchWhatsAppMeta, downloadMedia, transcribeAudio },
    });

    expect(out.transcripts).toHaveLength(1);
    expect(transcribeAudio).toHaveBeenCalledTimes(1);
    expect(out.combinedText).toBe('[Voice message transcript (voice1.ogg)]: Check the Vancouver deployment.');
  });

  it('Slack & Discord: download private/CDN audio and fail-open when ASR fails', async () => {
    const dlSlack = await downloadSlackPrivateFile('https://files.slack.com/files-pri/a/voice.m4a', 'xoxb-1', {
      deps: {
        downloadMedia: async (opts) => {
          expect(opts.authHeader).toBe('Bearer xoxb-1');
          return { ok: true, buffer: SAMPLE_OGG_B, contentType: 'audio/mp4', sizeBytes: SAMPLE_OGG_B.length, finalUrl: opts.url };
        },
      },
    });
    expect(dlSlack.ok).toBe(true);

    const dlDiscord = await downloadDiscordAttachment('https://cdn.discordapp.com/attachments/1/2/voice.ogg', {
      deps: {
        downloadMedia: async (opts) => {
          expect(opts.authHeader).toBeUndefined();
          return { ok: true, buffer: SAMPLE_OGG_B, contentType: 'audio/ogg', sizeBytes: SAMPLE_OGG_B.length, finalUrl: opts.url };
        },
      },
    });
    expect(dlDiscord.ok).toBe(true);

    // Fail-open when ASR throws
    const res = await transcribeInboundAudioAttachments({
      channel: 'discord',
      attachments: [{ filename: 'note.ogg', contentType: 'audio/ogg', downloadUrl: 'https://cdn.discordapp.com/attachments/1/2/note.ogg' }],
      deps: {
        downloadMedia: async () => ({ ok: true, buffer: SAMPLE_OGG_B, contentType: 'audio/ogg', sizeBytes: SAMPLE_OGG_B.length, finalUrl: 'https://cdn.discordapp.com/x' }),
        transcribeAudio: async () => { throw new Error('ASR offline'); },
      },
    });
    expect(res.transcripts).toEqual([]);
    expect(res.combinedText).toBe('');
    expect(res.errors[0]).toContain('asr_failed');
  });

  it('downloadWhatsAppMedia returns not_configured when token is missing', async () => {
    const r = await downloadWhatsAppMedia('m1', '');
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.reason).toBe('not_configured');
  });

  it('channel enrichers merge voice transcripts cleanly and stay fail-open', async () => {
    const baseMsg: InboundMessage = {
      channel: 'whatsapp',
      providerMessageId: 'w1',
      externalThreadId: '15551234567',
      externalUserId: '15551234567',
      text: 'Quick note',
      attachments: [{ filename: 'audio.ogg', contentType: 'audio/ogg', providerId: 'mid-1' }],
      receivedAt: new Date(),
      replyTarget: { channel: 'whatsapp', to: '15551234567', phoneNumberId: 'p1', contextMessageId: 'w1' },
    };
    const deps = {
      fetchWhatsAppMeta: async () => ({ url: 'https://lookaside.fbsbx.com/m1', mime_type: 'audio/ogg' }),
      downloadMedia: async () => ({ ok: true as const, buffer: SAMPLE_OGG_A, contentType: 'audio/ogg', sizeBytes: SAMPLE_OGG_A.length, finalUrl: 'https://lookaside.fbsbx.com/m1' }),
      transcribeAudio: async () => 'Ship Wave 3C today.',
    };
    const waEnriched = await enrichWhatsAppInboundMedia(baseMsg, deps);
    expect(waEnriched.text).toBe('Quick note\n\n[Voice message transcript (audio.ogg)]: Ship Wave 3C today.');

    const slackMsg: InboundMessage = {
      ...baseMsg,
      channel: 'slack',
      text: '',
      attachments: [{ filename: 'memo.m4a', contentType: 'audio/mp4', downloadUrl: 'https://files.slack.com/files-pri/1/memo.m4a' }],
      replyTarget: { channel: 'slack', teamId: 'T1', channelId: 'D1', threadTs: '', isDm: true },
    };
    const slackEnriched = await enrichSlackInboundMedia(slackMsg, deps);
    expect(slackEnriched.text).toBe('[Voice message transcript (memo.m4a)]: Ship Wave 3C today.');

    const discordMsg: InboundMessage = {
      ...baseMsg,
      channel: 'discord',
      text: '',
      attachments: [{ filename: 'clip.ogg', contentType: 'audio/ogg', downloadUrl: 'https://cdn.discordapp.com/attachments/1/2/clip.ogg' }],
      replyTarget: { channel: 'discord', applicationId: 'a1', interactionToken: 't1', channelId: 'c1', isGuild: false, tokenExpiresAt: Date.now() + 60_000 },
    };
    const discordEnriched = await enrichDiscordInboundMedia(discordMsg, deps);
    expect(discordEnriched.text).toBe('[Voice message transcript (clip.ogg)]: Ship Wave 3C today.');

    expect(mergeVoiceTranscriptIntoText('', 'hello')).toBe('hello');
  });
});

describe('downloadSlackPrivateFile (Slack host allowlist + Bearer auth)', () => {
  it('rejects non-*.slack.com hosts (and non-https) without fetching or sending Authorization', async () => {
    const downloadMedia = jest.fn(async (opts: any) => ({
      ok: true as const, buffer: SAMPLE_OGG_A, contentType: 'audio/ogg', sizeBytes: SAMPLE_OGG_A.length, finalUrl: opts.url,
    }));
    for (const bad of [
      'https://evil.example.com/voice.m4a',
      'https://slack.com.evil.example.com/voice.m4a',
      'https://evil-slack.com/voice.m4a',
      'https://files.slack.com@evil.example.com/voice.m4a',
      'https://user:pass@files.slack.com/files-pri/a/voice.m4a',
      'https://files.slack.com:8443/files-pri/a/voice.m4a',
      'http://files.slack.com/files-pri/a/voice.m4a',
      'not a url',
    ]) {
      const res = await downloadSlackPrivateFile(bad, 'xoxb-secret-token', { deps: { downloadMedia } });
      expect(res.ok).toBe(false);
      if (!res.ok) expect(res.reason).toBe('blocked_ssrf');
    }
    expect(downloadMedia).not.toHaveBeenCalled();
  });

  it('downloads an allowed files.slack.com or slack.com URL with the Bearer header', async () => {
    const calls: Array<{ url: string; authHeader?: string }> = [];
    const downloadMedia = jest.fn(async (opts: any) => {
      calls.push({ url: opts.url, authHeader: opts.authHeader });
      return { ok: true as const, buffer: SAMPLE_OGG_A, contentType: 'audio/ogg', sizeBytes: SAMPLE_OGG_A.length, finalUrl: opts.url };
    });
    for (const good of [
      'https://files.slack.com/files-pri/a/voice.m4a',
      'https://slack.com/api/files.info/voice.m4a',
    ]) {
      const res = await downloadSlackPrivateFile(good, 'xoxb-secret-token', { deps: { downloadMedia } });
      expect(res.ok).toBe(true);
    }
    expect(calls.map((c) => c.url)).toEqual([
      'https://files.slack.com/files-pri/a/voice.m4a',
      'https://slack.com/api/files.info/voice.m4a',
    ]);
    for (const c of calls) expect(c.authHeader).toBe('Bearer xoxb-secret-token');
  });

  it('Slack audio transcription refuses a malicious attachment URL before any download', async () => {
    const downloadMedia = jest.fn(async () => ({ ok: true as const, buffer: SAMPLE_OGG_A, contentType: 'audio/ogg', sizeBytes: SAMPLE_OGG_A.length, finalUrl: 'https://evil.example.com' }));
    const transcribeAudio = jest.fn(async () => 'should-not-run');
    const out = await transcribeInboundAudioAttachments({
      channel: 'slack',
      authToken: 'xoxb-secret-token',
      attachments: [{ filename: 'memo.m4a', contentType: 'audio/mp4', downloadUrl: 'https://evil.example.com/voice.m4a' }],
      deps: { downloadMedia, transcribeAudio },
    });
    expect(downloadMedia).not.toHaveBeenCalled();
    expect(transcribeAudio).not.toHaveBeenCalled();
    expect(out.transcripts).toEqual([]);
    expect(out.errors[0]).toContain('blocked_ssrf');
  });
});

describe('synthesizeChannelVoiceReply (optional Auto-TTS)', () => {
  it('skips cleanly when disabled', async () => {
    const res = await synthesizeChannelVoiceReply({ text: 'Hello!', enabled: false });
    expect(res).toEqual({ ok: false, skipped: true });
  });

  it('cleans markdown code blocks & links and synthesizes audio when enabled', async () => {
    const spoken = prepareTextForChannelTts('Check [docs](https://example.com) and:\n```ts\nconst x = 1;\n```\nAll done!');
    expect(spoken).toContain('Check docs');
    expect(spoken).toContain('(code snippet omitted)');
    expect(spoken).not.toContain('https://example.com');

    const ttsBuf = Buffer.from('ID3-fake-mp3-bytes');
    const res = await synthesizeChannelVoiceReply({
      text: 'Deployment is green! See https://example.com/logs',
      enabled: true,
      voice: 'Cherry',
      deps: { textToSpeech: async () => ({ audio: ttsBuf, mimeType: 'audio/mpeg' }) },
    });
    expect(res.ok).toBe(true);
    if (res.ok) {
      expect(res.audio.equals(ttsBuf)).toBe(true);
      expect(res.filename).toBe('digby-reply.mp3');
      expect(res.mimeType).toBe('audio/mpeg');
    }
  });

  it('never throws or blocks text delivery when TTS backend errors', async () => {
    const res = await synthesizeChannelVoiceReply({
      text: 'Reply text still goes through.',
      enabled: true,
      deps: { textToSpeech: async () => { throw new Error('TTS seat unavailable'); } },
    });
    expect(res.ok).toBe(false);
    if (!res.ok) expect(res.error).toContain('TTS seat unavailable');
  });
});

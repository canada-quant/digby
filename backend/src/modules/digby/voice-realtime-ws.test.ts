import { EventEmitter } from 'events';
import {
  Pcm16TurnDetector,
  VOICE_REALTIME_WS_PATH_RE,
  VOICE_SUBPROTOCOL,
  bridgeVoiceRealtimeSocket,
  extractVoiceRealtimeToken,
  isAllowedVoiceWsOrigin,
  pcm16Rms,
  pcm16ToWav,
  type VoiceRealtimeSocket,
} from './voice-realtime-ws';

function makeTonePcm(amplitude: number, ms: number, sampleRate = 16_000): Buffer {
  const samples = Math.floor((sampleRate * ms) / 1000);
  const buf = Buffer.alloc(samples * 2);
  for (let i = 0; i < samples; i++) {
    const val = Math.round(Math.sin((2 * Math.PI * 440 * i) / sampleRate) * amplitude * 32767);
    buf.writeInt16LE(Math.max(-32768, Math.min(32767, val)), i * 2);
  }
  return buf;
}

class FakeWs extends EventEmitter implements VoiceRealtimeSocket {
  sent: any[] = [];
  closed = false;
  send(data: string): void {
    this.sent.push(JSON.parse(data));
  }
  close(): void {
    if (this.closed) return;
    this.closed = true;
    this.emit('close');
  }
}

describe('voice-realtime-ws (SOTA Phase 4C)', () => {
  it('matches canonical /api/digby voice WS path and extracts auth without query tokens', () => {
    expect(VOICE_REALTIME_WS_PATH_RE.test('/api/digby/voice/realtime/ws')).toBe(true);
    expect(VOICE_REALTIME_WS_PATH_RE.test('/api/digby/voice/realtime/ws/')).toBe(true);
    expect(VOICE_REALTIME_WS_PATH_RE.test('/api/digby/desktop-live/ws')).toBe(false);

    expect(extractVoiceRealtimeToken({ headers: { authorization: 'Bearer jwt-1' } }).token).toBe('jwt-1');
    expect(extractVoiceRealtimeToken({ headers: { cookie: 'foo=1; cm_access=jwt-cookie; bar=2' } }).token).toBe('jwt-cookie');
    expect(
      extractVoiceRealtimeToken({ headers: { 'sec-websocket-protocol': `${VOICE_SUBPROTOCOL}, digby-auth.jwt-proto` } }),
    ).toEqual({ token: 'jwt-proto', subprotocol: VOICE_SUBPROTOCOL, source: 'subprotocol' });
    expect(extractVoiceRealtimeToken({ headers: {} }).token).toBeNull();
  });

  it('wraps PCM16 into a valid 44-byte RIFF/WAVE header and detects speech → silence turns', () => {
    const silence = makeTonePcm(0.0, 100);
    const speech = makeTonePcm(0.4, 100);
    expect(pcm16Rms(silence)).toBe(0);
    expect(pcm16Rms(speech)).toBeGreaterThan(0.2);

    const wav = pcm16ToWav(speech, 16_000);
    expect(wav.subarray(0, 4).toString('ascii')).toBe('RIFF');
    expect(wav.subarray(8, 12).toString('ascii')).toBe('WAVE');
    expect(wav.readUInt32LE(24)).toBe(16_000);
    expect(wav.readUInt32LE(40)).toBe(speech.length);

    const vad = new Pcm16TurnDetector({ speechStartMs: 100, endSilenceMs: 200, minUtteranceMs: 100 });
    expect(vad.push(silence)).toBeNull();
    const startEv = vad.push(speech);
    expect(startEv?.type).toBe('speech_start');
    vad.push(speech);
    expect(vad.push(silence)).toBeNull();
    const endEv = vad.push(silence);
    expect(endEv?.type).toBe('turn_end');
    if (endEv?.type === 'turn_end') {
      expect(endEv.reason).toBe('silence');
      expect(endEv.pcm.length).toBeGreaterThan(0);
    }
  });

  it('streams STT → LLM → progressive TTS chunks and aborts mid-playback on speech barge-in', async () => {
    const ws = new FakeWs();
    let releaseSecondTts!: () => void;
    const secondTtsGate = new Promise<void>((r) => { releaseSecondTts = r; });

    bridgeVoiceRealtimeSocket(ws, 'user-1', {
      vadOptions: { speechStartMs: 80, endSilenceMs: 160, minUtteranceMs: 80 },
      transcribe: async () => 'What is the weather?',
      generateReply: async () => 'It is sunny and twenty degrees in Victoria.',
      synthesize: async (_text, { signal }, onChunk) => {
        await onChunk({ index: 0, audio: Buffer.from('AUDIO_PART_0'), mimeType: 'audio/wav' }, 2);
        await secondTtsGate;
        if (!signal.aborted) {
          await onChunk({ index: 1, audio: Buffer.from('AUDIO_PART_1'), mimeType: 'audio/wav' }, 2);
        }
      },
    });

    expect(ws.sent[0]).toMatchObject({ type: 'ready', protocol: VOICE_SUBPROTOCOL, state: 'listening' });

    // Speak + pause to trigger turn
    ws.emit('message', makeTonePcm(0.4, 100), true);
    ws.emit('message', makeTonePcm(0.4, 100), true);
    ws.emit('message', makeTonePcm(0.0, 100), true);
    ws.emit('message', makeTonePcm(0.0, 100), true);

    await new Promise((r) => setTimeout(r, 40));
    expect(ws.sent.some((m) => m.type === 'transcript' && m.role === 'user' && m.text === 'What is the weather?')).toBe(true);
    expect(ws.sent.some((m) => m.type === 'audio_chunk' && m.seq === 0)).toBe(true);

    // User interrupts mid-playback (barge-in)!
    ws.emit('message', makeTonePcm(0.5, 100), true);
    releaseSecondTts();
    await new Promise((r) => setTimeout(r, 30));

    expect(ws.sent.some((m) => m.type === 'barge_in' && m.reason === 'speech')).toBe(true);
    expect(ws.sent.some((m) => m.type === 'audio_chunk' && m.seq === 1)).toBe(false);
    ws.close();
  });

  it('rejects missing or cross-origin Origin headers for cookie-authenticated WS handshakes', () => {
    expect(isAllowedVoiceWsOrigin({ headers: { host: 'digby.ai' } })).toBe(false);
    expect(isAllowedVoiceWsOrigin({ headers: { host: 'digby.ai', origin: 'https://evil.example' } })).toBe(false);
    expect(isAllowedVoiceWsOrigin({ headers: { host: 'digby.ai', origin: 'https://digby.ai' } })).toBe(true);
  });

  it('recovers state to listening when a text turn returns empty reply and enforces quota/DLP preflight', async () => {
    const { EventEmitter } = await import('events');
    const fakeWs = Object.assign(new EventEmitter(), {
      sent: [] as any[],
      send(data: string) { this.sent.push(JSON.parse(data)); },
      close: jest.fn(),
    });
    const { bridgeVoiceRealtimeSocket } = await import('./voice-realtime-ws');
    bridgeVoiceRealtimeSocket(fakeWs as any, 'u1', {
      checkQuotaAndDlp: async (_uid, text) =>
        text.includes('123-45-6789')
          ? { ok: false, code: 'dlp_policy_blocked', message: 'Blocked by DLP' }
          : { ok: true, text },
      generateReply: async () => '',
      synthesize: async () => undefined,
    });
    fakeWs.emit('message', JSON.stringify({ type: 'text', text: 'SSN 123-45-6789' }), false);
    await new Promise((r) => setTimeout(r, 30));
    expect(fakeWs.sent.some((m) => m.type === 'error' && m.code === 'dlp_policy_blocked')).toBe(true);

    fakeWs.sent = [];
    fakeWs.emit('message', JSON.stringify({ type: 'text', text: 'Hello' }), false);
    await new Promise((r) => setTimeout(r, 30));
    expect(fakeWs.sent.some((m) => m.type === 'state' && m.state === 'listening')).toBe(true);
    fakeWs.emit('close');
  });
});

import { describe, it, expect } from 'vitest';
import {
  VOICE_SUBPROTOCOL,
  buildVoiceRealtimeWsUrl,
  buildVoiceSubprotocols,
  float32ToPcm16,
} from './realtime-voice-client';

describe('realtime-voice-client (SOTA Phase 4C)', () => {
  it('derives WSS/WS realtime endpoint cleanly without query-string tokens', () => {
    expect(buildVoiceRealtimeWsUrl('https://digby.ai/chat/123?foo=bar')).toBe('wss://digby.ai/api/digby/voice/realtime/ws');
    expect(buildVoiceRealtimeWsUrl('http://localhost:3000')).toBe('ws://localhost:3000/api/digby/voice/realtime/ws');
    expect(buildVoiceSubprotocols()).toEqual([VOICE_SUBPROTOCOL]);
    expect(buildVoiceSubprotocols('jwt.abc.def')).toEqual([VOICE_SUBPROTOCOL, 'digby-auth.jwt.abc.def']);
  });

  it('downsamples 48kHz Float32 audio to 16kHz signed 16-bit PCM cleanly', () => {
    const input = new Float32Array(480);
    for (let i = 0; i < input.length; i++) input[i] = 0.5;
    const pcm = float32ToPcm16(input, 48_000, 16_000);
    expect(pcm.length).toBe(160);
    expect(pcm[0]).toBeGreaterThan(15_000);
    expect(pcm[0]).toBeLessThan(17_000);
  });
});

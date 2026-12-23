import { readFileSync } from 'node:fs';
import { describe, it, expect } from 'vitest';

const VIEW = readFileSync(new URL('./CodeSessionView.tsx', import.meta.url), 'utf8');
const CLIENT = readFileSync(new URL('../../../lib/realtime-voice-client.ts', import.meta.url), 'utf8');

describe('Transcript top gradient scrim & SOTA 2-button voice composer', () => {
  it('renders a non-interactive top gradient fade scrim above the chat transcript scroller', () => {
    expect(VIEW).toContain('data-transcript-top-fade');
    expect(VIEW).toContain('pointer-events-none absolute top-0 left-0 right-4 z-10 h-10 bg-gradient-to-b from-background');
    expect(VIEW).toContain("paddingTop: '24px'");
  });

  it('keeps the composer to the clean SOTA 2-button voice layout (HandsFreeToggle + Mic; no 3rd Phone button)', () => {
    expect(VIEW).toContain('<HandsFreeToggle handsFree={handsFree} />');
    expect(VIEW).not.toContain('<RealtimeVoiceControl');
    expect(VIEW).not.toContain("from './RealtimeVoiceOverlay'");
  });

  it('RealtimeVoiceClient rejects once on handshake failure instead of firing duplicate error toasts', () => {
    expect(CLIENT).toContain('if (settled) {');
    expect(CLIENT).not.toContain('Realtime voice WebSocket connection failed');
  });
});

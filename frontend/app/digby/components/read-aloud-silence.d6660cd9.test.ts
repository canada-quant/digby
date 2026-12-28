/**
 * Ticket d6660cd9 — read-aloud silence reasons + client capability report
 * source pins (repo convention for browser-bound code, see
 * tts-progress.2774d2b7.test.ts / speech-cluster.7e760e91.pin.test.ts).
 *
 * Guards the three pieces of the ticket:
 *  - the chat UI reports this browser's speech capability to the server,
 *  - a silent read-aloud renders a short inline reason under the answer
 *    (and never pretends the device-voice fallback can speak with 0 voices),
 *  - the platform state (setup + overview) carries voice/TTS readiness.
 */
import { describe, expect, it } from 'vitest';
import { readFileSync } from 'fs';
import { fileURLToPath } from 'url';

const TRANSCRIPT_SRC = readFileSync(fileURLToPath(new URL('./code-transcript.tsx', import.meta.url)), 'utf8');
const SPEECH_LAYER_SRC = readFileSync(fileURLToPath(new URL('../../../lib/speech-audio.ts', import.meta.url)), 'utf8');
const DIGBY_API_SRC = readFileSync(fileURLToPath(new URL('../../../lib/api/digby.ts', import.meta.url)), 'utf8');
const ACCOUNT_TOOLS_SRC = readFileSync(fileURLToPath(new URL('../../../../backend/src/modules/digby/platform/account-tools.ts', import.meta.url)), 'utf8');
const INSTANCE_SETUP_SRC = readFileSync(fileURLToPath(new URL('../../../../backend/src/modules/digby/platform/instance-setup.ts', import.meta.url)), 'utf8');

describe('d6660cd9 — browser capability report + inline silence reason', () => {
  it('the chat UI reports capability to POST /digby/speech/client-status (deduped)', () => {
    expect(TRANSCRIPT_SRC).toContain('voiceApi.reportClientStatus(collectVoiceClientCapability()');
    expect(DIGBY_API_SRC).toContain("apiClient.post('/digby/speech/client-status'");
    expect(DIGBY_API_SRC).toContain("apiClient.get('/digby/speech/status'");
    expect(SPEECH_LAYER_SRC).toMatch(/export function collectVoiceClientCapability\(/);
  });

  it('a silent read-aloud renders an inline role=status notice under the answer', () => {
    expect(TRANSCRIPT_SRC).toContain('data-read-aloud-notice');
    expect(TRANSCRIPT_SRC).toMatch(/role="status"/);
    expect(TRANSCRIPT_SRC).toContain('readAloudSilenceReasonKey(collectVoiceClientCapability()');
    expect(SPEECH_LAYER_SRC).toMatch(/export function readAloudSilenceReasonKey\(/);
    // The notice keeps the hover-revealed action row pinned visible on desktop.
    expect(TRANSCRIPT_SRC).toContain('!!readAloudNotice');
  });

  it('a zero-voice browser still surfaces the reason inline when the device-voice degrade runs', () => {
    // The degrade gate keeps browserTtsAvailable() (an engine may speak a
    // default voice even when getVoices() is empty early); the notice names
    // the zero-voice cause when the report says none are installed.
    expect(SPEECH_LAYER_SRC).toMatch(/export function browserTtsSpeakable\(/);
    expect(TRANSCRIPT_SRC).toContain('!ghostRead && browserTtsAvailable()');
    expect(TRANSCRIPT_SRC).toMatch(/setReadAloudNotice\(browserTtsSpeakable\(\) \? null : t\(readAloudSilenceReasonKey\(capAfter\)\)\);\n\s+readAloudPlaying\(deviceVoiceToken\);/);
  });

  it('the platform state exposes voice/TTS: a read_aloud setup feature for every viewer + an overview voice field', () => {
    expect(INSTANCE_SETUP_SRC).toContain("key: 'read_aloud'");
    expect(INSTANCE_SETUP_SRC).toContain('serverTtsAvailable: voiceAvailable');
    expect(ACCOUNT_TOOLS_SRC).toContain('voiceClientProblem(client)');
    expect(ACCOUNT_TOOLS_SRC).toContain('readVoiceClientCapability(userId)');
    expect(ACCOUNT_TOOLS_SRC).toContain('instanceTtsAvailable,');
  });

  it('the read-aloud help doc documents the real control path and the silence reasons', () => {
    const doc = readFileSync(fileURLToPath(new URL('../../../../docs/VOICE.md', import.meta.url)), 'utf8');
    expect(doc).toContain('**speaker** button in the action row');
    expect(doc).toContain('If nothing plays');
    expect(doc).toMatch(/Account → Admin → Endpoints → Model roles/);
  });
});

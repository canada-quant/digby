/**
 * Voice client capability (ticket d6660cd9) — the pure contract for what a
 * user's BROWSER last reported about its speech / audio capability.
 *
 * WHY THIS EXISTS: the assistant could not answer "why can't you read out
 * loud" from platform state — get_instance_setup had no voice/TTS row for a
 * non-admin and get_account_overview had no voice field, and nothing recorded
 * whether the browser on the other side had speechSynthesis voices installed,
 * had seen a user gesture, or was holding audio blocked. This leaf is the
 * shared vocabulary: the browser POSTs a report (routes → speech-client-status
 * stores it per user), instance-setup and get_account_overview read it, and
 * the chat UI uses the same predicates to show an inline reason when read-aloud
 * produced no sound.
 *
 * PURE LEAF — no imports; safe to import from instance-setup.ts (which stays
 * dependency-free) and from tests.
 */

export type VoiceAudioContextState = 'running' | 'suspended' | 'interrupted' | 'closed' | 'unavailable' | 'unknown';

export const VOICE_AUDIO_CONTEXT_STATES: readonly VoiceAudioContextState[] = Object.freeze([
  'running', 'suspended', 'interrupted', 'closed', 'unavailable', 'unknown',
]);

/** What the browser sends to POST /api/digby/speech/client-status. Every field is optional on the wire; normalize fills honest defaults. */
export interface VoiceClientCapabilityInput {
  /** 'speechSynthesis' in window */
  speechSynthesis?: unknown;
  /** speechSynthesis.getVoices().length */
  voiceCount?: unknown;
  /** voices whose localService is true (installed on the device) */
  localVoiceCount?: unknown;
  /** voices with an English lang tag — a voice we would actually pick */
  englishVoiceCount?: unknown;
  /** navigator.userActivation?.hasBeenActive — a user gesture has happened in this page */
  userActivation?: unknown;
  /** the shared AudioContext's state at report time */
  audioContextState?: unknown;
}

/** The normalized, stored report. */
export interface VoiceClientCapability {
  speechSynthesis: boolean;
  voiceCount: number;
  localVoiceCount: number;
  englishVoiceCount: number;
  /** null = the browser did not expose userActivation (older Safari / Firefox). */
  userActivation: boolean | null;
  audioContextState: VoiceAudioContextState;
  reportedAt: string;
}

const MAX_VOICE_COUNT = 9999;

function count(value: unknown): number {
  const n = typeof value === 'number' ? value : Number(value);
  if (!Number.isFinite(n) || n < 0) return 0;
  return Math.min(MAX_VOICE_COUNT, Math.floor(n));
}

/** Pure: validate + clamp a browser report into the stored shape. Never throws; unknown shapes become an honest empty report. */
export function normalizeVoiceClientCapability(input: unknown, now: Date = new Date()): VoiceClientCapability {
  const raw = (input && typeof input === 'object' && !Array.isArray(input) ? input : {}) as Record<string, unknown>;
  const speechSynthesis = raw.speechSynthesis === true;
  const voiceCount = speechSynthesis ? count(raw.voiceCount) : 0;
  const localVoiceCount = speechSynthesis ? Math.min(voiceCount, count(raw.localVoiceCount)) : 0;
  const englishVoiceCount = speechSynthesis ? Math.min(voiceCount, count(raw.englishVoiceCount)) : 0;
  const audioContextState = (VOICE_AUDIO_CONTEXT_STATES as readonly string[]).includes(String(raw.audioContextState))
    ? (raw.audioContextState as VoiceAudioContextState)
    : 'unknown';
  return {
    speechSynthesis,
    voiceCount,
    localVoiceCount,
    englishVoiceCount,
    userActivation: typeof raw.userActivation === 'boolean' ? raw.userActivation : null,
    audioContextState,
    reportedAt: now.toISOString(),
  };
}

/**
 * The single browser-side reason audio is not expected to play right now, in
 * user words — or null when nothing in the report explains silence.
 *
 * Order is deliberate: an audio context held suspended (autoplay block) and a
 * page that never saw a gesture are the causes a read-aloud tap can fix; the
 * missing-voice cases only matter for the device-voice fallback, so they are
 * reported after the gesture checks and only name the fallback.
 */
export function voiceClientProblem(client: VoiceClientCapability | null | undefined): string | null {
  if (!client) return null;
  if (client.audioContextState === 'suspended' || client.audioContextState === 'interrupted') {
    return 'Browser audio is blocked until you tap the page — tap Read aloud again to allow sound.';
  }
  if (client.userActivation === false) {
    return 'This page has not had a tap yet; browsers only start audio after a user gesture.';
  }
  if (!client.speechSynthesis) {
    return 'This browser has no speechSynthesis, so the device-voice fallback cannot speak.';
  }
  if (client.voiceCount === 0) {
    return 'No voices are installed for browser speech on this device, so the device-voice fallback has nothing to say.';
  }
  if (client.englishVoiceCount === 0) {
    return 'No English voice is installed for browser speech on this device.';
  }
  return null;
}

/** One model-facing sentence describing the last browser report ('' when none was ever reported is the caller's choice). */
export function voiceClientSentence(client: VoiceClientCapability | null | undefined): string {
  if (!client) return 'No browser speech capability has been reported for this account yet.';
  const parts: string[] = [
    `speechSynthesis ${client.speechSynthesis ? 'available' : 'unavailable'}`,
    `${client.voiceCount} voice${client.voiceCount === 1 ? '' : 's'} reported (${client.localVoiceCount} installed locally)`,
  ];
  if (client.userActivation === false) parts.push('no user gesture yet in the page');
  if (client.audioContextState === 'suspended' || client.audioContextState === 'interrupted') parts.push(`audio context ${client.audioContextState}`);
  const problem = voiceClientProblem(client);
  return `Last browser report (${client.reportedAt}): ${parts.join(', ')}.${problem ? ` Likely cause: ${problem}` : ''}`;
}

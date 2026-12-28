/**
 * Pure voice & audio helpers for Digby mobile (mic dictation, progressive
 * streaming Read aloud TTS, and adaptive Hands-free VAD loop).
 * Zero React Native imports so Node's test runner exercises every branch directly.
 */

export type HandsFreePhase =
  | 'off'
  | 'starting'
  | 'listening'
  | 'hearing'
  | 'transcribing'
  | 'thinking'
  | 'speaking'
  | 'muted';

export type VadSensitivity = 'sensitive' | 'normal' | 'noisy';

export interface VoicePrefs {
  /** TTS voice name (e.g. 'Cherry', 'Serena', 'Ethan', 'Jennifer', 'Ryan', 'Katerina'). */
  voiceId: string;
  /** Playback speed multiplier (0.85, 1.0, 1.15, 1.3). */
  playbackRate: number;
  /** Adaptive VAD sensitivity preset. */
  sensitivity: VadSensitivity;
}

export const VOICE_SPEED_OPTIONS = [0.85, 1.0, 1.15, 1.3] as const;

export const DEFAULT_VOICE_PREFS: VoicePrefs = {
  voiceId: 'Cherry',
  playbackRate: 1.0,
  sensitivity: 'normal',
};

export interface VadState {
  startedAt: number;
  heardSpeech: boolean;
  firstSpeechAt: number | null;
  silenceSince: number | null;
  /** Adaptive ambient noise floor (dBFS, typically -68..-22). */
  noiseFloorDb: number;
  /** Calibration sample accumulator during the opening calibrationMs window. */
  calibrationSamples: number[];
  /** True once ambient calibration has finished. */
  calibrated: boolean;
  /** Number of finite metering samples observed so far (detects unsupported metering). */
  validSamples: number;
}

export interface VadConfig {
  /** Sensitivity preset (overrides default margins/floors when explicit dB thresholds are omitted). */
  sensitivity?: VadSensitivity;
  /** Optional hard override: dB threshold above which audio counts as human speech. */
  speechDb?: number;
  /** Optional hard override: dB threshold below which audio counts as silence after speech. */
  silenceDb?: number;
  /** dB above adaptive noise floor required to start speech. */
  startMarginDb?: number;
  /** dB above adaptive noise floor required to sustain speech (hysteresis). */
  continueMarginDb?: number;
  /** Absolute floor on the adaptive start threshold so near-silence doesn't false-trigger. */
  minSpeechDb?: number;
  /** Initial room-noise calibration duration (ms). */
  calibrationMs?: number;
  /** Continuous silence duration (ms) after speech before committing the turn. */
  silenceCommitMs?: number;
  /** Minimum speech span (ms) required before committing. */
  minSpeechMs?: number;
  /** Max recording duration (ms) before rolling over / committing. */
  maxTurnMs?: number;
}

export type VadDecision = 'listening' | 'hearing' | 'commit' | 'rollover';

const SENSITIVITY_PRESETS: Record<
  VadSensitivity,
  {
    startMarginDb: number;
    continueMarginDb: number;
    minSpeechDb: number;
    silenceCommitMs: number;
    minSpeechMs: number;
  }
> = {
  sensitive: {
    startMarginDb: 8.5,
    continueMarginDb: 4.5,
    minSpeechDb: -54,
    silenceCommitMs: 1150,
    minSpeechMs: 240,
  },
  normal: {
    startMarginDb: 11,
    continueMarginDb: 6,
    minSpeechDb: -48,
    silenceCommitMs: 1050,
    minSpeechMs: 280,
  },
  noisy: {
    startMarginDb: 14,
    continueMarginDb: 8,
    minSpeechDb: -40,
    silenceCommitMs: 950,
    minSpeechMs: 320,
  },
};

const DEFAULT_CALIBRATION_MS = 480;
const DEFAULT_MAX_TURN_MS = 45_000;
const FLOOR_MIN_DB = -68;
const FLOOR_MAX_DB = -22;
const FLOOR_INIT_DB = -54;

function clamp(v: number, lo: number, hi: number): number {
  return Math.max(lo, Math.min(hi, v));
}

function median(values: readonly number[]): number {
  if (!values.length) return FLOOR_INIT_DB;
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 === 1 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) / 2;
}

export function createVadState(now: number, initialFloorDb = FLOOR_INIT_DB): VadState {
  return {
    startedAt: now,
    heardSpeech: false,
    firstSpeechAt: null,
    silenceSince: null,
    noiseFloorDb: clamp(initialFloorDb, FLOOR_MIN_DB, FLOOR_MAX_DB),
    calibrationSamples: [],
    calibrated: false,
    validSamples: 0,
  };
}

/**
 * Advance the adaptive hands-free voice-activity detector by one dBFS metering sample.
 *
 * Calibrates to the ambient room noise floor during the first ~480 ms (and tracks
 * slow drift while idle: fast-fall / slow-rise), then applies hysteresis margins
 * above the floor so quiet rooms, arm's-length iPhone mics, AirPods HFP, and noisy
 * cafés all trigger and commit reliably.
 */
export function evaluateVadSample(
  state: VadState,
  meteringDb: number | undefined,
  now: number,
  cfg?: VadConfig
): { next: VadState; decision: VadDecision } {
  const preset = SENSITIVITY_PRESETS[cfg?.sensitivity ?? 'normal'];
  const startMarginDb = cfg?.startMarginDb ?? preset.startMarginDb;
  const continueMarginDb = cfg?.continueMarginDb ?? preset.continueMarginDb;
  const minSpeechDb = cfg?.minSpeechDb ?? preset.minSpeechDb;
  const calibrationMs = cfg?.calibrationMs ?? DEFAULT_CALIBRATION_MS;
  const silenceCommitMs = cfg?.silenceCommitMs ?? preset.silenceCommitMs;
  const minSpeechMs = cfg?.minSpeechMs ?? preset.minSpeechMs;
  const maxTurnMs = cfg?.maxTurnMs ?? DEFAULT_MAX_TURN_MS;

  const elapsed = Math.max(0, now - state.startedAt);
  const hasFiniteDb = typeof meteringDb === 'number' && Number.isFinite(meteringDb) && meteringDb > -159.5 && meteringDb <= 0;
  const db = typeof meteringDb === 'number' && Number.isFinite(meteringDb) ? meteringDb : -160;

  let noiseFloorDb = state.noiseFloorDb;
  let calibrationSamples = state.calibrationSamples;
  let calibrated = state.calibrated;
  const validSamples = hasFiniteDb ? state.validSamples + 1 : state.validSamples;

  if (!calibrated) {
    if (hasFiniteDb && calibrationSamples.length < 16) {
      calibrationSamples = [...calibrationSamples, db];
    }
    if (elapsed >= calibrationMs) {
      calibrated = true;
      if (calibrationSamples.length > 0) {
        // Use lower-median (40th percentile) so a brief initial tap or breath doesn't inflate the floor.
        const sorted = [...calibrationSamples].sort((a, b) => a - b);
        const idx = Math.floor((sorted.length - 1) * 0.4);
        noiseFloorDb = clamp(sorted[idx] ?? median(sorted), FLOOR_MIN_DB, FLOOR_MAX_DB);
      }
    }
  } else if (!state.heardSpeech && hasFiniteDb) {
    // Fast-fall / slow-rise ambient floor tracking (mirrors web hands-free-vad.ts).
    const alpha = db < noiseFloorDb ? 0.25 : 0.03;
    noiseFloorDb = clamp(noiseFloorDb + (db - noiseFloorDb) * alpha, FLOOR_MIN_DB, FLOOR_MAX_DB);
  }

  const speechStartDb =
    cfg?.speechDb !== undefined
      ? cfg.speechDb
      : Math.max(noiseFloorDb + startMarginDb, minSpeechDb);
  const speechContinueDb =
    cfg?.silenceDb !== undefined
      ? cfg.silenceDb
      : Math.max(noiseFloorDb + continueMarginDb, minSpeechDb - 5);

  let heardSpeech = state.heardSpeech;
  let firstSpeechAt = state.firstSpeechAt;
  let silenceSince = state.silenceSince;

  // During calibration, only immediately break out if the speaker starts loud and clear.
  const canStartSpeech = calibrated || db >= Math.max(speechStartDb + 6, -28);

  if (!heardSpeech) {
    if (canStartSpeech && db >= speechStartDb) {
      heardSpeech = true;
      firstSpeechAt = now;
      silenceSince = null;
      calibrated = true;
    }
  } else {
    if (db >= speechStartDb) {
      silenceSince = null;
    } else if (db <= speechContinueDb) {
      if (silenceSince === null) silenceSince = now;
    } else {
      // Borderline energy between continueDb and startDb: hold active so we don't chop mid-word.
      silenceSince = null;
    }
  }

  const next: VadState = {
    startedAt: state.startedAt,
    heardSpeech,
    firstSpeechAt,
    silenceSince,
    noiseFloorDb,
    calibrationSamples: calibrated ? [] : calibrationSamples,
    calibrated,
    validSamples,
  };

  if (heardSpeech && silenceSince !== null && firstSpeechAt !== null) {
    const spokeFor = silenceSince - firstSpeechAt;
    const silentFor = now - silenceSince;
    if (spokeFor >= minSpeechMs && silentFor >= silenceCommitMs) {
      return { next, decision: 'commit' };
    }
    // Brief transient pop (click/cough < minSpeechMs) followed by silence: reset cleanly to listening!
    if (spokeFor < minSpeechMs && silentFor >= 650) {
      return {
        next: {
          ...next,
          heardSpeech: false,
          firstSpeechAt: null,
          silenceSince: null,
        },
        decision: 'listening',
      };
    }
  }

  if (elapsed >= maxTurnMs) {
    return { next, decision: heardSpeech ? 'commit' : 'rollover' };
  }

  return { next, decision: heardSpeech ? 'hearing' : 'listening' };
}

/**
 * Convert an iOS/Android AVAudioRecorder dBFS metering value (-160..0) into a
 * perceptually smooth 0..1 amplitude level for voice orbs & waveform visualizers.
 */
export function meteringDbToLevel(meteringDb: number | undefined, floorDb = -56): number {
  if (typeof meteringDb !== 'number' || !Number.isFinite(meteringDb) || meteringDb <= -120) return 0;
  const lo = clamp(floorDb, -70, -25);
  const hi = -8;
  const norm = clamp((meteringDb - lo) / (hi - lo), 0, 1);
  // Subtle gamma curve so conversational speech feels responsive without pinning at 1.0.
  return Math.pow(norm, 0.85);
}

/**
 * Dedupe signature for auto-speaking assistant replies in Hands-Free mode.
 * Survives optimistic `live-...` -> persisted DB UUID re-keying during syncTranscript.
 */
export function replySpeechSignature(text: string): string {
  const norm = stripMarkdownForSpeech(text, 600).toLowerCase();
  if (!norm) return '';
  let h = 2166136261;
  for (let i = 0; i < norm.length; i += 1) {
    h ^= norm.charCodeAt(i);
    h = Math.imul(h, 16777619);
  }
  return `${norm.length}:${(h >>> 0).toString(36)}`;
}

export interface OrderedAudioItem<T> {
  index: number;
  payload: T;
}

/**
 * Pure ordered queue for progressive streaming TTS chunks (/api/digby/tts/stream).
 * Backend synthesizes chunks concurrently so chunk 1 may arrive before chunk 0; this
 * buffer guarantees strict 0, 1, 2, ... playback order with minimal latency.
 */
export interface OrderedChunkQueue<T> {
  push: (index: number, payload: T) => T[];
  markStreamEnded: () => T[];
  hasPending: () => boolean;
  isComplete: () => boolean;
}

export function createOrderedChunkQueue<T>(): OrderedChunkQueue<T> {
  const pending = new Map<number, T>();
  let nextIndex = 0;
  let streamEnded = false;

  const drainReady = (): T[] => {
    const ready: T[] = [];
    while (pending.has(nextIndex)) {
      ready.push(pending.get(nextIndex)!);
      pending.delete(nextIndex);
      nextIndex += 1;
    }
    return ready;
  };

  return {
    push(index: number, payload: T): T[] {
      if (index < nextIndex) return [];
      pending.set(index, payload);
      return drainReady();
    },
    markStreamEnded(): T[] {
      streamEnded = true;
      const ready = drainReady();
      // If a gap occurred (e.g. partial stream failure), flush remaining indices in sorted order.
      if (pending.size > 0) {
        const keys = [...pending.keys()].sort((a, b) => a - b);
        for (const k of keys) {
          ready.push(pending.get(k)!);
          pending.delete(k);
        }
      }
      return ready;
    },
    hasPending(): boolean {
      return pending.size > 0;
    },
    isComplete(): boolean {
      return streamEnded && pending.size === 0;
    },
  };
}

/** Map a recorded file URI to MIME type + filename for POST /api/digby/transcribe. */
export function recordingMetaForUri(uri: string): { mimeType: string; filename: string } {
  const lower = (uri || '').toLowerCase().split('?')[0];
  if (lower.endsWith('.wav')) return { mimeType: 'audio/wav', filename: 'recording.wav' };
  if (lower.endsWith('.webm')) return { mimeType: 'audio/webm', filename: 'recording.webm' };
  if (lower.endsWith('.mp3')) return { mimeType: 'audio/mpeg', filename: 'recording.mp3' };
  if (lower.endsWith('.caf')) return { mimeType: 'audio/x-caf', filename: 'recording.caf' };
  if (lower.endsWith('.3gp')) return { mimeType: 'audio/3gpp', filename: 'recording.3gp' };
  return { mimeType: 'audio/mp4', filename: 'recording.m4a' };
}

/** Map a TTS response MIME type to a cache file extension for native playback. */
export function audioExtForMime(mimeType: string): string {
  const lower = (mimeType || '').toLowerCase();
  if (lower.includes('wav')) return 'wav';
  if (lower.includes('mp4') || lower.includes('m4a') || lower.includes('aac')) return 'm4a';
  if (lower.includes('ogg') || lower.includes('opus')) return 'ogg';
  return 'mp3';
}

/** Append transcribed dictation cleanly onto an existing composer draft. */
export function appendTranscript(draft: string, transcript: string): string {
  const spoken = transcript.trim();
  if (!spoken) return draft;
  if (!draft.trim()) return spoken;
  if (draft.endsWith('\n')) return `${draft}${spoken}`;
  return `${draft.trimEnd()} ${spoken}`;
}

/**
 * Convert assistant markdown into clean plain prose for Read aloud / Hands-free TTS.
 * Strips fenced code blocks, internal protocol blocks, markdown punctuation, links
 * (keeping link text), HTML tags, and caps length so TTS starts promptly.
 */
export function stripMarkdownForSpeech(markdown: string, maxChars = 4000): string {
  if (!markdown) return '';
  const cleaned = markdown
    // Strip internal email/iMessage protocol blocks
    .replace(/\[SEND_EMAIL\][\s\S]*?\[\/SEND_EMAIL\]/gi, ' ')
    .replace(/\[IMESSAGE_DRAFT\][\s\S]*?\[\/IMESSAGE_DRAFT\]/gi, ' ')
    // Replace fenced code blocks with a brief pause marker.
    .replace(/```[\s\S]*?```/g, ' ')
    // Remove markdown images ![alt](url)
    .replace(/!\[[^\]]*\]\([^)]*\)/g, '')
    // Convert markdown links [label](url) -> label
    .replace(/\[([^\]]+)\]\([^)]*\)/g, '$1')
    // Strip inline code backticks while keeping the identifier
    .replace(/`([^`]+)`/g, '$1')
    // Strip HTML tags (<br>, etc.)
    .replace(/<[^>]+>/g, ' ')
    // Strip heading hashes, blockquote markers, and list bullets at line starts
    .replace(/^\s{0,3}(?:#{1,6}\s+|>\s*|[-*+]\s+)/gm, '')
    // Strip bold / italic / strikethrough markers
    .replace(/(\*\*|__|~~|\*|_)/g, '')
    // Collapse excess whitespace
    .replace(/\s+/g, ' ')
    .trim();

  if (cleaned.length <= maxChars) return cleaned;
  const sliced = cleaned.slice(0, maxChars);
  const lastSentence = Math.max(sliced.lastIndexOf('. '), sliced.lastIndexOf('? '), sliced.lastIndexOf('! '));
  return lastSentence > maxChars * 0.5 ? sliced.slice(0, lastSentence + 1).trim() : `${sliced.trim()}…`;
}

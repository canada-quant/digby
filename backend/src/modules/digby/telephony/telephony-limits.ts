/**
 * SUP-7 telephony — every bound in one place (leaf, constants only).
 *
 * LATENCY BUDGETS (milliseconds) are what one voice turn should take, from the
 * caller going quiet to the first audio of the answer. Each stage is measured
 * and logged per turn (call id prefix and numbers only — never words); a stage
 * over its budget logs a warn. They are targets, not timeouts: the hard
 * timeouts below are what end a stage.
 */

export const LATENCY_BUDGET_MS = Object.freeze({
  /** Silence that ends the caller's turn (VAD end-of-speech). */
  endpointing: 700,
  /** Speech-to-text of one utterance. */
  stt: 1_200,
  /** The short tool-less agent turn (one utility-seat call). */
  model: 2_000,
  /** Opt-in owner read-tool turn (two model calls + 2.5s lookup cap). */
  toolTurnModel: 5_000,
  /** Text-to-speech until the first frame goes out. */
  ttsFirstAudio: 1_000,
  /** End of speech → first audio of the answer (tool-less turn). */
  total: 4_500,
  /** End of speech → first audio of the answer (opt-in owner read-tool turn). */
  toolTurnTotal: 7_500,
});

export const HARD_TIMEOUT_MS = Object.freeze({
  stt: 6_000,
  model: 8_000,
  /** Outer cap for an opt-in owner read-tool turn (2× model calls + 2.5s tool cap). */
  toolTurn: 18_500,
  tts: 8_000,
  /** The media WebSocket must present its call token this soon after connecting. */
  mediaStart: 5_000,
});

export const TELEPHONY_LIMITS = Object.freeze({
  /** A reply text is cut to this many characters (about three SMS segments). */
  smsReplyMaxChars: 480,
  /** An outbound text Digby composes (send_sms) is at most this long. */
  smsSendMaxChars: 480,
  /** Inbound text kept and framed for a run. */
  smsInboundMaxChars: 1_600,
  /** One call never runs longer (seconds). */
  maxCallSeconds: 600,
  /** Caller + agent exchanges on one call. */
  maxTurns: 20,
  /** An outbound call (the recipient is not the owner) is shorter. */
  maxOutboundTurns: 6,
  /** One caller utterance is cut here (seconds of audio). */
  maxUtteranceSeconds: 30,
  /** A voicemail recording (seconds). */
  voicemailMaxSeconds: 120,
  /** What the voice agent says in one turn (characters). */
  voiceSayMaxChars: 320,
  /** What an outbound call says first (characters). */
  callMessageMaxChars: 600,
  /** Allowed callers / texters per line. */
  allowListMax: 50,
  greetingMax: 300,
  labelMax: 60,
  /** Webhook signatures older than this are refused (Telnyx timestamp; the replay window for both). */
  signatureToleranceSec: 300,
  /** Texts from one remote number to one line in a window. */
  senderPerWindow: 20,
  senderWindowSec: 600,
  /** Calls from one remote number to one line in a window. */
  callsPerWindow: 5,
  callsWindowSec: 600,
  /** "Message from an unknown number" inbox notes per line per hour. */
  unknownNotesPerHour: 10,
  /** Phone verification: code lifetime, wrong guesses, codes sent per hour. */
  verifyCodeTtlSec: 600,
  verifyMaxAttempts: 5,
  verifyMaxSendsPerHour: 5,
  /** A media session's call token lifetime. */
  callTokenTtlSec: 300,
  /** Live media sessions one process holds. */
  maxMediaSessions: 24,
  /** Log page size (admin log, activity). */
  listPage: 50,
  /** Voicemail transcription retries (the cron) before giving up. */
  voicemailMaxAttempts: 12,
});

/** μ-law 8 kHz mono: 8 000 bytes per second, 160 bytes per 20 ms frame. */
export const MULAW_RATE = 8_000;
export const FRAME_MS = 20;
export const FRAME_BYTES = 160;

/** VAD / turn-taking parameters (voice-session.ts). */
export const VAD = Object.freeze({
  /** RMS (16-bit PCM) below this is never speech. */
  minRms: 450,
  /** Speech is this many times above the running noise floor. */
  floorFactor: 3,
  /** Consecutive speech this long starts an utterance. */
  speechStartMs: 160,
  /** Caller speech this long while the agent talks stops playback (barge-in). */
  bargeInMs: 280,
  /** Silence after speech this long ends the caller's turn. */
  endSilenceMs: LATENCY_BUDGET_MS.endpointing,
  /** Utterances shorter than this (speech time) are noise. */
  minUtteranceMs: 250,
});

/** Playback pacing: audio is sent ahead of real time by at most this much. */
export const PLAYBACK_LEAD_MS = 1_500;
export const PLAYBACK_CHUNK_MS = 500;

/**
 * Cost estimates (micro-dollars, USD). List prices for Canadian local numbers
 * as published by each provider in 2026 — an ESTIMATE shown on call records,
 * never a bill. An admin can override both in Admin → Phone.
 */
export const DEFAULT_PRICES = Object.freeze({
  twilio: { perMinuteMicros: 14_000, perSmsMicros: 8_300 },
  telnyx: { perMinuteMicros: 7_000, perSmsMicros: 4_500 },
});

/** Monthly cap defaults (the telephony_settings row's column defaults). */
export const DEFAULT_CAPS = Object.freeze({ userMonthlyMinutes: 300, userMonthlySms: 500 });

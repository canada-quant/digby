/**
 * Speech — speech-to-text and text-to-speech on the ASR / TTS SEATS.
 *
 * 2026-09-22 (owner: no frontier models anywhere; every model call
 * admin-editable): replaces the OpenAI whisper-1 / tts-1 calls that lived in
 * integrations/openai.integration.ts (deleted).
 *
 * SPEECH-TO-TEXT — `transcribeAudio` (chat voice notes from browsers without
 * on-device recognition; the youtube_pipe audio fallback):
 *   1. the `asr` model-role override (a registered endpoint's OpenAI-compatible
 *      POST /audio/transcriptions) — resolved through the model-roles service's
 *      cached read (dynamic import, fail-open);
 *   2. the self-hosted STT service when STT_BASE_URL is set (Parakeet-TDT via
 *      achetronic/parakeet, OpenAI-compatible, CPU-only, no per-request cost;
 *      handles hour-scale YouTube audio);
 *   3. DashScope qwen3-asr-flash (DASHSCOPE_API_KEY) — the cloud safety net for
 *      short clips (the model takes ≤ 5 minutes / 10 MB of audio per request;
 *      verified live 2026-09-22: 241 s OK, 333 s → 400 "audio is too long").
 *   An earlier leg failing → warn + next leg; nothing left → the error surfaces.
 *
 * SPEAKERS (CHAT-13) — `transcribeAudioDetailed` runs the same chain and, when
 * asked to diarize, sends diarize=true ONLY to a self-hosted leg whose server
 * advertises it (GET <base>/audio/capabilities — the Digby-built STT image).
 * Any other leg answers the plain request and the result says why there are
 * no speakers (`speakers: null`, `speakersReason`). `transcribeAudio` (every
 * existing caller) is unchanged.
 *
 * TEXT-TO-SPEECH — `textToSpeech` (the speaker button on transcripts; the Mac
 * app's voice mode plays the same bytes):
 *   1. the `tts` model-role override (OpenAI-compatible POST /audio/speech →
 *      audio bytes; mp3 requested);
 *   2. DashScope qwen3-tts-flash (built-in default): the multimodal-generation
 *      API returns a 24 kHz mono 16-bit WAV URL per request (24 h expiry);
 *      long answers are split at sentence boundaries into ≤600-character
 *      requests (the documented limit — 1200 chars produced garbled, repeated
 *      audio in the 2026-09-22 live test) and the WAV chunks are concatenated.
 *
 * GHOST MODE (2026-11-19, docs/GHOST_MODE.md): speech for a ghost chat must
 * never leave the instance's own infrastructure. A ghost request (`ghost:
 * true`) runs on the seat's FIRST leg only — the one that serves when nothing
 * fails — and only when that leg is self-hosted (isSelfHostedModelHost: its
 * host is not a hosted model API, or SOVEREIGN_EGRESS_ALLOW_HOSTS lists it).
 * A hosted (or missing) first leg throws GhostSpeechRefusedError before any
 * request is made, and a failing self-hosted leg surfaces its error: the
 * fallback chain is skipped entirely, so no ghost speech ever reaches a hosted
 * provider. A non-ghost request behaves exactly as before.
 */

import axios from 'axios';
import logger from '../../utils/logger';
import { assertSovereignUrlAllowed, externalProviderEnvKey, sovereignStrictMode } from './platform/sovereign-strict';
import { isSelfHostedModelHost } from '../../config/model-profile';
import { providerAuthHeaders } from './coding/provider-key-pool';

const DASHSCOPE_MULTIMODAL_URL = 'https://dashscope-intl.aliyuncs.com/api/v1/services/aigc/multimodal-generation/generation';
/** OpenAI-compatible chat route — qwen3-asr-flash takes `input_audio` parts here (verified live 2026-09-22). */
const DASHSCOPE_COMPAT_CHAT_URL = 'https://dashscope-intl.aliyuncs.com/compatible-mode/v1/chat/completions';
/** Built-in DashScope speech models (intl / Singapore region). */
export const DASHSCOPE_ASR_MODEL = 'qwen3-asr-flash';
export const DASHSCOPE_TTS_MODEL = 'qwen3-tts-flash';
/** qwen3-tts-flash voice used when the caller names none (the old default was OpenAI's "nova"). */
export const DEFAULT_TTS_VOICE = 'Cherry';
/** Voice names an OpenAI-style caller may still send — mapped onto qwen3-tts-flash voices
 *  (48 voices exist: Cherry, Serena, Ethan, Chelsie, Momo, Vivian, Jennifer, Ryan, Katerina, …). */
const OPENAI_VOICE_MAP: Record<string, string> = {
  nova: 'Cherry', alloy: 'Serena', echo: 'Ethan', fable: 'Jennifer', onyx: 'Ryan', shimmer: 'Katerina',
};
/** qwen3-tts-flash text budget per request: 600 characters documented; longer
 *  input is accepted and billed but the audio degrades (live test 2026-09-22). */
const TTS_CHUNK_CHARS = 600;
/** 8 × 600 chars covers the controller's 4096-char read-aloud cap. */
const TTS_MAX_CHUNKS = 8;

// ── Seat resolution (asr / tts overrides are registry specs) ─────────────────

interface NonChatTarget { url: string; model: string; apiKey: string; spec: string }

/**
 * The `<role>` model-role override target, or null when the seat runs its
 * built-in default. Dynamic import + fail-open: a missing/broken config module
 * must never take speech down. Unresolvable specs (endpoint deleted/disabled/
 * renamed) fall back to the built-in chain with a warn.
 */
async function resolveNonChatRole(role: 'asr' | 'tts', pathSuffix: string): Promise<NonChatTarget | null> {
  let spec = '';
  try {
    const { getModelRoleOverrides } = await import('./model-endpoints/model-roles.service');
    spec = ((await getModelRoleOverrides()) as Record<string, string>)[role] ?? '';
    if (!spec) return null;
    const { resolveRegistryModel } = await import('./model-endpoints/model-endpoints.service');
    const reg = await resolveRegistryModel(spec);
    if (!reg) {
      logger.warn(`speech: ${role} role override "${spec}" no longer resolves — using the built-in chain`);
      return null;
    }
    return { url: `${reg.baseUrl}${pathSuffix}`, model: reg.model, apiKey: reg.apiKey ?? '', spec };
  } catch (err: any) {
    logger.warn(`speech: ${role} role config unreadable (${err?.message || err}) — using the built-in chain`);
    return null;
  }
}

// ── Ghost posture (which leg a ghost request may run on) ─────────────────────

export type SpeechKind = 'asr' | 'tts';
/** The leg a speech seat runs FIRST: its model-role override, the self-hosted
 *  STT service (asr only), the built-in DashScope model, or nothing at all. */
export type SpeechLeg = 'override' | 'stt_service' | 'dashscope' | 'none';

export interface SpeechSeatPosture {
  kind: SpeechKind;
  leg: SpeechLeg;
  /** True when the first leg's host is a self-hosted endpoint — the only case a ghost request may run. */
  selfHosted: boolean;
}

function urlHost(url: string): string {
  try { return new URL(url).hostname; } catch { return ''; }
}

/** Pure: the first leg of the asr chain transcribeAudio would run, and whether it is self-hosted. */
function asrSeatPosture(override: NonChatTarget | null, sttBaseUrl: string, dashscopeKey: string): SpeechSeatPosture {
  if (override) return { kind: 'asr', leg: 'override', selfHosted: isSelfHostedModelHost(urlHost(override.url)) };
  if (sttBaseUrl) return { kind: 'asr', leg: 'stt_service', selfHosted: isSelfHostedModelHost(urlHost(sttBaseUrl)) };
  if (dashscopeKey) return { kind: 'asr', leg: 'dashscope', selfHosted: isSelfHostedModelHost(urlHost(DASHSCOPE_COMPAT_CHAT_URL)) };
  return { kind: 'asr', leg: 'none', selfHosted: false };
}

/** Pure: the first leg of the tts chain synthesizeSpeechProgressively would run, and whether it is self-hosted. */
function ttsSeatPosture(override: NonChatTarget | null, dashscopeKey: string): SpeechSeatPosture {
  if (override) return { kind: 'tts', leg: 'override', selfHosted: isSelfHostedModelHost(urlHost(override.url)) };
  if (dashscopeKey) return { kind: 'tts', leg: 'dashscope', selfHosted: isSelfHostedModelHost(urlHost(DASHSCOPE_MULTIMODAL_URL)) };
  return { kind: 'tts', leg: 'none', selfHosted: false };
}

function sttBaseUrlFromEnv(): string {
  return (process.env.STT_BASE_URL || '').trim().replace(/\/+$/, '');
}

/**
 * Where a GHOST speech request would run on this instance right now (the
 * status GET and the /tts/stream pre-check — the stream must answer 409 before
 * it commits to NDJSON headers). Never throws (resolveNonChatRole is
 * fail-open; an unreadable seat reads as the built-in chain).
 */
export async function ghostSpeechPosture(kind: SpeechKind): Promise<SpeechSeatPosture> {
  const dashscopeKey = (externalProviderEnvKey('DASHSCOPE_API_KEY') || '').trim();
  if (kind === 'asr') {
    return asrSeatPosture(await resolveNonChatRole('asr', '/audio/transcriptions'), sttBaseUrlFromEnv(), dashscopeKey);
  }
  return ttsSeatPosture(await resolveNonChatRole('tts', '/audio/speech'), dashscopeKey);
}

/**
 * Instance-side read-aloud availability (ticket d6660cd9): can this instance
 * synthesize speech at all right now? Same first-leg truth ghostSpeechPosture
 * uses (model-role override, else the built-in DashScope key), minus the
 * internal seat spec — safe for a non-admin setup view. Never throws.
 */
export interface TtsAvailability {
  available: boolean;
  leg: SpeechLeg;
  selfHosted: boolean;
}

export async function ttsAvailability(): Promise<TtsAvailability> {
  // Without a booted env (unit tests / bare tooling) the model-role store is
  // not loaded at all — importing it pulls config/env (which exits on a
  // missing DATABASE_URL), so answer from the env-only built-in leg instead.
  const envBooted = Boolean(process.env.DATABASE_URL && process.env.JWT_SECRET);
  if (process.env.JEST_WORKER_ID && !envBooted) {
    const key = (externalProviderEnvKey('DASHSCOPE_API_KEY') || '').trim();
    return { available: Boolean(key), leg: key ? 'dashscope' : 'none', selfHosted: false };
  }
  try {
    const posture = await ghostSpeechPosture('tts');
    return { available: posture.leg !== 'none', leg: posture.leg, selfHosted: posture.selfHosted };
  } catch (err: any) {
    logger.warn(`speech: tts availability probe failed (${err?.message || err}) — reporting unavailable`);
    return { available: false, leg: 'none', selfHosted: false };
  }
}

export const GHOST_SPEECH_REFUSED_CODE = 'GHOST_SPEECH_REFUSED';

/** A ghost request whose seat is not a self-hosted endpoint (or has no leg at all). Maps to 409. */
export class GhostSpeechRefusedError extends Error {
  readonly code = GHOST_SPEECH_REFUSED_CODE;
  constructor(readonly kind: SpeechKind) {
    super(
      `Speech in a ghost chat would leave the private endpoint: the ${kind === 'asr' ? 'Speech-to-text (ASR)' : 'Text-to-speech'} seat ` +
        'is not a self-hosted endpoint on this instance. An admin can assign a self-hosted model to it (Account → Admin → Endpoints → Model roles).',
    );
    this.name = 'GhostSpeechRefusedError';
  }
}

// ── Speech-to-text ───────────────────────────────────────────────────────────

async function postTranscription(
  url: string,
  opts: { model: string; apiKey: string; timeoutMs: number },
  audioBuffer: Buffer,
  filename: string,
  mimeType: string,
): Promise<string> {
  assertSovereignUrlAllowed(url, 'speech.transcribeAudio');
  const FormData = require('form-data');
  const form = new FormData();
  form.append('file', audioBuffer, { filename, contentType: mimeType });
  form.append('model', opts.model);
  form.append('response_format', 'text');

  const response = await axios.post(url, form, {
    headers: providerAuthHeaders(opts.apiKey, url, form.getHeaders()),
    timeout: opts.timeoutMs,
    // Long-form transcripts (hour-scale videos) and their audio uploads must
    // not trip axios' default body limits.
    maxContentLength: 100 * 1024 * 1024,
    maxBodyLength: 200 * 1024 * 1024,
  });

  return typeof response.data === 'string'
    ? response.data.trim()
    : (response.data?.text || '').trim();
}

/** Normalize a browser/yt-dlp MIME to what DashScope names in a data URI. */
function asrDataUriMime(mimeType: string, filename: string): string {
  const m = (mimeType || '').toLowerCase().split(';')[0].trim();
  if (m && m !== 'application/octet-stream') return m;
  const ext = (filename.split('.').pop() || '').toLowerCase();
  const byExt: Record<string, string> = { wav: 'audio/wav', mp3: 'audio/mpeg', m4a: 'audio/mp4', webm: 'audio/webm', ogg: 'audio/ogg', flac: 'audio/flac', aac: 'audio/aac' };
  return byExt[ext] || 'audio/wav';
}

/** DashScope qwen3-asr-flash through the OpenAI-compatible chat route: the audio
 *  rides inline as a base64 data URI in an `input_audio` part; the transcript is
 *  the message content string. Formats verified live: wav, mp3, webm/opus,
 *  ogg/opus, m4a. ≤5 min / 10 MB per request. */
async function transcribeWithDashScope(audioBuffer: Buffer, filename: string, mimeType: string, apiKey: string): Promise<string> {
  assertSovereignUrlAllowed(DASHSCOPE_COMPAT_CHAT_URL, 'speech.transcribeWithDashScope');
  const dataUri = `data:${asrDataUriMime(mimeType, filename)};base64,${audioBuffer.toString('base64')}`;
  const response = await axios.post(DASHSCOPE_COMPAT_CHAT_URL, {
    model: DASHSCOPE_ASR_MODEL,
    messages: [{ role: 'user', content: [{ type: 'input_audio', input_audio: { data: dataUri } }] }],
    stream: false,
    asr_options: { enable_itn: false },
  }, {
    headers: providerAuthHeaders(apiKey, DASHSCOPE_COMPAT_CHAT_URL, { 'Content-Type': 'application/json' }),
    timeout: 120_000,
    maxBodyLength: 20 * 1024 * 1024,
  });
  const content = response.data?.choices?.[0]?.message?.content;
  const text = typeof content === 'string'
    ? content
    : Array.isArray(content) ? content.map((c: any) => (typeof c?.text === 'string' ? c.text : '')).join('') : '';
  return text.trim();
}

/** What the built-in ASR chain would run on this instance (for status text). */
export function builtInAsrChain(): string[] {
  const legs: string[] = [];
  const sttBaseUrl = (process.env.STT_BASE_URL || '').trim();
  if (sttBaseUrl) legs.push(`self-hosted STT ${sttBaseUrl} (model ${(process.env.STT_MODEL || 'whisper-1').trim()})`);
  if (externalProviderEnvKey('DASHSCOPE_API_KEY')) legs.push(`DashScope ${DASHSCOPE_ASR_MODEL}`);
  return legs;
}

export interface TranscribeOpts {
  /** Probe-only: run the DashScope leg alone (no override, no self-hosted STT). */
  onlyDashScope?: boolean;
  /** Ghost chat: the first leg only, and only when it is self-hosted — no fallback (GhostSpeechRefusedError otherwise). */
  ghost?: boolean;
}

/** One leg of the asr chain, as the chain hands it to a leg runner. */
type AsrLeg =
  | { leg: 'override' | 'stt_service'; url: string; model: string; apiKey: string }
  | { leg: 'dashscope'; apiKey: string };

/**
 * The asr chain itself (override → self-hosted STT → DashScope), shared by
 * transcribeAudio and transcribeAudioDetailed so both make the same leg
 * choices, the same ghost gate and the same fallbacks; `run` performs one
 * leg's request.
 */
async function runAsrChain<T>(opts: TranscribeOpts | undefined, run: (leg: AsrLeg) => Promise<T>): Promise<T> {
  const sttBaseUrl = opts?.onlyDashScope ? '' : sttBaseUrlFromEnv();
  const dashscopeKey = (externalProviderEnvKey('DASHSCOPE_API_KEY') || '').trim();
  const hasBuiltInLeg = !!sttBaseUrl || !!dashscopeKey;
  // Ghost: no fallback at all — the first leg answers or its error surfaces.
  const noFallback = !!opts?.ghost;

  const override = opts?.onlyDashScope ? null : await resolveNonChatRole('asr', '/audio/transcriptions');
  // Ghost gate: decided on the SAME resolution the legs below run on, before
  // any audio leaves the process.
  if (opts?.ghost && !asrSeatPosture(override, sttBaseUrl, dashscopeKey).selfHosted) throw new GhostSpeechRefusedError('asr');
  if (override) {
    try {
      // Self-hosted override servers can be CPU-only too: long YouTube audio
      // (≤45min) transcribes in minutes (the leg runner's 600 s timeout).
      return await run({ leg: 'override', url: override.url, model: override.model, apiKey: override.apiKey });
    } catch (err: any) {
      if (noFallback || !hasBuiltInLeg) throw err;
      logger.warn(`transcribeAudio: asr role override "${override.spec}" failed (${err?.message || err}) — falling back to the built-in STT chain`);
    }
  }
  if (sttBaseUrl) {
    try {
      return await run({
        leg: 'stt_service',
        url: `${sttBaseUrl}/audio/transcriptions`,
        model: (process.env.STT_MODEL || 'whisper-1').trim(),
        apiKey: (process.env.STT_API_KEY || 'digby-local-stt').trim(),
      });
    } catch (err: any) {
      if (noFallback || !dashscopeKey) throw err;
      logger.warn(`transcribeAudio: STT service at ${sttBaseUrl} failed (${err?.message || err}) — falling back to DashScope ${DASHSCOPE_ASR_MODEL} (≤5 min of audio)`);
    }
  }
  if (dashscopeKey) return run({ leg: 'dashscope', apiKey: dashscopeKey });
  throw new Error('Speech-to-text is not configured on this instance: assign a model to the Speech-to-text (ASR) seat (Account → Admin → Endpoints → Model roles), set STT_BASE_URL (self-hosted STT), or set DASHSCOPE_API_KEY.');
}

/** Self-hosted CPU: long YouTube audio (≤45min) transcribes in minutes. */
const ASR_LEG_TIMEOUT_MS = 600_000;

/** One plain (text) request on a leg — exactly what every leg sent before diarization existed. */
function plainLegTranscription(leg: AsrLeg, audioBuffer: Buffer, filename: string, mimeType: string): Promise<string> {
  if (leg.leg === 'dashscope') return transcribeWithDashScope(audioBuffer, filename, mimeType, leg.apiKey);
  return postTranscription(leg.url, { model: leg.model, apiKey: leg.apiKey, timeoutMs: ASR_LEG_TIMEOUT_MS }, audioBuffer, filename, mimeType);
}

export async function transcribeAudio(audioBuffer: Buffer, filename: string, mimeType: string, opts?: TranscribeOpts): Promise<string> {
  return runAsrChain(opts, (leg) => plainLegTranscription(leg, audioBuffer, filename, mimeType));
}

// ── Speaker diarization (CHAT-13, docs/VOICE.md "Who said what") ─────────────
//
// Only a SELF-HOSTED leg whose server advertises diarization (GET
// <base>/audio/capabilities → { diarization: { enabled: true } }, the
// Digby-built STT image) is ever sent diarize=true. No hosted leg in the chain
// diarizes natively (DashScope qwen3-asr-flash has no speaker output, and a
// hosted override is never probed), so a hosted leg answers the plain request
// and the result says why there are no speakers. The chain, the ghost gate and
// the fallbacks are runAsrChain's, unchanged: diarization never adds a leg,
// and a ghost request still never leaves the self-hosted first leg.

/** Speaker hints, passed through to the STT server (1..MAX_DIARIZE_SPEAKERS). */
export interface DiarizeHints {
  numSpeakers?: number;
  minSpeakers?: number;
  maxSpeakers?: number;
}

/** The most speakers a hint may name (the STT image's own limit). */
export const MAX_DIARIZE_SPEAKERS = 16;

/** One piece of transcript and who said it (S1, S2… in order of first appearance). */
export interface SpeakerSegment { speaker: string; start: number; end: number; text: string }
/** Who spoke when, straight from the diarizer (includes speech with no transcribed words). */
export interface SpeakerTurn { speaker: string; start: number; end: number }

/**
 * Why a diarize request came back without speakers:
 *  - hosted_provider: the leg that answered is a hosted provider; none in the
 *    chain diarizes natively, so it was sent the plain request;
 *  - seat_unsupported: a self-hosted seat whose server does not advertise
 *    diarization (e.g. stock parakeet, an older Digby STT image);
 *  - diarization_failed: the server advertised it but the diarized request
 *    failed, so the same seat answered the plain request.
 */
export type SpeakersUnavailableReason = 'hosted_provider' | 'seat_unsupported' | 'diarization_failed';

export interface DetailedTranscription {
  text: string;
  /** Labels in order of first appearance, or null when the transcript carries no speakers. */
  speakers: string[] | null;
  segments: SpeakerSegment[] | null;
  turns: SpeakerTurn[] | null;
  /** Set exactly when speakers is null. */
  speakersReason: SpeakersUnavailableReason | null;
}

const CAPABILITY_TTL_MS = 60_000;
const CAPABILITY_TIMEOUT_MS = 3_000;
const capabilityCache = new Map<string, { at: number; diarization: boolean; maxSpeakers: number | null }>();

/** Test seam: forget cached capability answers. */
export function resetSpeechCapabilityCache(): void { capabilityCache.clear(); }

/** The capabilities URL for a leg's /audio/transcriptions URL. */
function capabilitiesUrl(transcriptionsUrl: string): string {
  return transcriptionsUrl.replace(/\/audio\/transcriptions$/, '/audio/capabilities');
}

/**
 * Does the STT server behind a SELF-HOSTED leg diarize? GET
 * <base>/audio/capabilities (cached 60 s). Any failure — 404 on a server that
 * predates the route, a timeout — reads as "no". Never called for a hosted
 * host: nothing is sent to a hosted provider to find out.
 */
async function legDiarization(url: string, apiKey: string): Promise<{ diarization: boolean; maxSpeakers: number | null }> {
  const capsUrl = capabilitiesUrl(url);
  const key = `${capsUrl}\u0000${apiKey}`;
  const hit = capabilityCache.get(key);
  if (hit && Date.now() - hit.at < CAPABILITY_TTL_MS) return { diarization: hit.diarization, maxSpeakers: hit.maxSpeakers };
  let diarization = false;
  let maxSpeakers: number | null = null;
  try {
    const res = await axios.get(capsUrl, {
      headers: providerAuthHeaders(apiKey, capsUrl),
      timeout: CAPABILITY_TIMEOUT_MS,
    });
    const d = res?.data?.diarization;
    diarization = d?.enabled === true;
    maxSpeakers = diarization && Number.isInteger(d?.max_speakers) ? d.max_speakers : null;
  } catch {
    diarization = false;
  }
  capabilityCache.set(key, { at: Date.now(), diarization, maxSpeakers });
  return { diarization, maxSpeakers };
}

/** "S1" for a string label; an integer index (stock parakeet's own diarizer) becomes S<n+1>. */
function speakerLabel(v: unknown): string {
  if (typeof v === 'number' && Number.isInteger(v) && v >= 0) return `S${v + 1}`;
  const s = String(v ?? '').trim();
  return s || 'S1';
}

function num(v: unknown): number {
  const n = typeof v === 'number' ? v : Number(v);
  return Number.isFinite(n) ? Math.max(0, n) : 0;
}

/** Pure: the STT server's diarize=true JSON → segments/turns/speakers (labels normalised). */
export function parseDiarizedResponse(data: any): Omit<DetailedTranscription, 'speakersReason'> {
  const segments: SpeakerSegment[] = (Array.isArray(data?.segments) ? data.segments : [])
    .filter((s: any) => s && typeof s.text === 'string')
    .map((s: any) => ({ speaker: speakerLabel(s.speaker), start: num(s.start), end: num(s.end), text: s.text.trim() }))
    .filter((s: SpeakerSegment) => s.text);
  const turns: SpeakerTurn[] = (Array.isArray(data?.turns) ? data.turns : [])
    .filter((t: any) => t && t.speaker !== undefined)
    .map((t: any) => ({ speaker: speakerLabel(t.speaker), start: num(t.start), end: num(t.end) }));
  const order: string[] = [];
  const listed = Array.isArray(data?.speakers) ? data.speakers.map(speakerLabel) : [];
  for (const s of [...listed, ...turns.map((t) => t.speaker), ...segments.map((s) => s.speaker)]) {
    if (!order.includes(s)) order.push(s);
  }
  const text = typeof data?.text === 'string' && data.text.trim()
    ? data.text.trim()
    : segments.map((s) => s.text).join(' ');
  return { text, speakers: order, segments, turns };
}

async function postDiarizedTranscription(
  leg: { url: string; model: string; apiKey: string },
  hints: DiarizeHints,
  audioBuffer: Buffer,
  filename: string,
  mimeType: string,
): Promise<Omit<DetailedTranscription, 'speakersReason'>> {
  const FormData = require('form-data');
  const form = new FormData();
  form.append('file', audioBuffer, { filename, contentType: mimeType });
  form.append('model', leg.model);
  form.append('diarize', 'true');
  if (hints.numSpeakers) form.append('num_speakers', String(hints.numSpeakers));
  if (hints.minSpeakers) form.append('min_speakers', String(hints.minSpeakers));
  if (hints.maxSpeakers) form.append('max_speakers', String(hints.maxSpeakers));
  const response = await axios.post(leg.url, form, {
    headers: providerAuthHeaders(leg.apiKey, leg.url, form.getHeaders()),
    timeout: ASR_LEG_TIMEOUT_MS,
    maxContentLength: 100 * 1024 * 1024,
    maxBodyLength: 200 * 1024 * 1024,
  });
  if (!response?.data || typeof response.data !== 'object' || !Array.isArray(response.data.segments)) {
    throw new Error('the STT server answered diarize=true without speaker segments');
  }
  return parseDiarizedResponse(response.data);
}

function withoutSpeakers(text: string, reason: SpeakersUnavailableReason): DetailedTranscription {
  return { text, speakers: null, segments: null, turns: null, speakersReason: reason };
}

/**
 * Pure: validate diarize hints from a request body. Absent/empty hints are
 * fine; anything else must be a whole number 1..MAX_DIARIZE_SPEAKERS, and
 * min ≤ max. Returns the hints or an error message.
 */
export function parseDiarizeHints(body: Record<string, unknown>): { hints: DiarizeHints } | { error: string } {
  const hints: DiarizeHints = {};
  for (const key of ['numSpeakers', 'minSpeakers', 'maxSpeakers'] as const) {
    const raw = body[key];
    if (raw === undefined || raw === null || raw === '') continue;
    const n = typeof raw === 'number' ? raw : Number(raw);
    if (!Number.isInteger(n) || n < 1 || n > MAX_DIARIZE_SPEAKERS) {
      return { error: `${key} must be a whole number from 1 to ${MAX_DIARIZE_SPEAKERS}` };
    }
    hints[key] = n;
  }
  if (hints.numSpeakers) {
    delete hints.minSpeakers;
    delete hints.maxSpeakers;
  } else if (hints.minSpeakers && hints.maxSpeakers && hints.minSpeakers > hints.maxSpeakers) {
    return { error: 'minSpeakers cannot be greater than maxSpeakers' };
  }
  return { hints };
}

/**
 * transcribeAudio plus speaker diarization when the leg that answers can do it
 * (see the section note above). The chain, the ghost gate and the fallbacks
 * are transcribeAudio's. A diarized request that fails on a server that
 * advertised it is retried ONCE on the same leg as a plain transcript
 * (speakersReason 'diarization_failed') rather than falling to another leg.
 */
export async function transcribeAudioDetailed(
  audioBuffer: Buffer,
  filename: string,
  mimeType: string,
  opts?: TranscribeOpts & { diarize?: DiarizeHints },
): Promise<DetailedTranscription> {
  const hints = opts?.diarize ?? {};
  return runAsrChain(opts, async (leg) => {
    if (leg.leg === 'dashscope' || !isSelfHostedModelHost(urlHost(leg.url))) {
      return withoutSpeakers(await plainLegTranscription(leg, audioBuffer, filename, mimeType), 'hosted_provider');
    }
    const caps = await legDiarization(leg.url, leg.apiKey);
    if (!caps.diarization) {
      return withoutSpeakers(await plainLegTranscription(leg, audioBuffer, filename, mimeType), 'seat_unsupported');
    }
    try {
      return { ...(await postDiarizedTranscription(leg, hints, audioBuffer, filename, mimeType)), speakersReason: null };
    } catch (err: any) {
      logger.warn(`transcribeAudioDetailed: diarized request failed on the ${leg.leg} leg (${err?.response?.data?.error?.message || err?.message || err}) — answering without speakers`);
      return withoutSpeakers(await plainLegTranscription(leg, audioBuffer, filename, mimeType), 'diarization_failed');
    }
  });
}

export interface SpeechCapabilities {
  /** True when the leg that answers first would diarize (diarize=true gives speakers). */
  diarization: boolean;
  /** Why not, when diarization is false: no seat at all, a hosted seat, or a server that does not advertise it. */
  reason: 'not_configured' | 'hosted_provider' | 'seat_unsupported' | null;
  /** The server's speaker limit when it diarizes. */
  maxSpeakers: number | null;
}

/**
 * What diarize=true would do on this instance right now, judged on the asr
 * chain's FIRST leg (the one that answers when nothing fails). Booleans and a
 * reason only — never a host, model or key. Never throws.
 */
export async function speechCapabilities(): Promise<SpeechCapabilities> {
  try {
    const dashscopeKey = (externalProviderEnvKey('DASHSCOPE_API_KEY') || '').trim();
    const sttBaseUrl = sttBaseUrlFromEnv();
    const override = await resolveNonChatRole('asr', '/audio/transcriptions');
    const posture = asrSeatPosture(override, sttBaseUrl, dashscopeKey);
    if (posture.leg === 'none') return { diarization: false, reason: 'not_configured', maxSpeakers: null };
    if (posture.leg === 'dashscope' || !posture.selfHosted) return { diarization: false, reason: 'hosted_provider', maxSpeakers: null };
    const leg = posture.leg === 'override' && override
      ? { url: override.url, apiKey: override.apiKey }
      : { url: `${sttBaseUrl}/audio/transcriptions`, apiKey: (process.env.STT_API_KEY || 'digby-local-stt').trim() };
    const caps = await legDiarization(leg.url, leg.apiKey);
    return caps.diarization
      ? { diarization: true, reason: null, maxSpeakers: caps.maxSpeakers }
      : { diarization: false, reason: 'seat_unsupported', maxSpeakers: null };
  } catch {
    return { diarization: false, reason: 'seat_unsupported', maxSpeakers: null };
  }
}

/** True when SOME leg of speech-to-text can run here (gates the youtube_pipe slow path). */
export async function sttConfigured(): Promise<boolean> {
  if ((process.env.STT_BASE_URL || '').trim() || (externalProviderEnvKey('DASHSCOPE_API_KEY') || '').trim()) return true;
  return !!(await resolveNonChatRole('asr', '/audio/transcriptions'));
}

// ── Text-to-speech ───────────────────────────────────────────────────────────

export interface SpeechAudio { audio: Buffer; mimeType: string; model: string; voice: string }

/** Split read-aloud text at sentence boundaries into ≤ TTS_CHUNK_CHARS pieces (bounded count). */
export function splitForSpeech(text: string, chunkChars = TTS_CHUNK_CHARS, maxChunks = TTS_MAX_CHUNKS): string[] {
  const clean = text.replace(/\s+/g, ' ').trim();
  if (!clean) return [];
  const sentences = clean.match(/[^.!?。！？]+[.!?。！？]+["')\]]*\s*|[^.!?。！？]+$/g) || [clean];
  const chunks: string[] = [];
  let cur = '';
  for (const s of sentences) {
    if ((cur + s).length > chunkChars && cur) {
      chunks.push(cur.trim());
      cur = '';
      if (chunks.length >= maxChunks) break;
    }
    if (s.length > chunkChars) {
      // A single run-on sentence longer than the budget: hard-split it.
      for (let i = 0; i < s.length && chunks.length < maxChunks; i += chunkChars) chunks.push(s.slice(i, i + chunkChars).trim());
      cur = '';
      continue;
    }
    cur += s;
  }
  if (cur.trim() && chunks.length < maxChunks) chunks.push(cur.trim());
  return chunks;
}

/** Reasoning XML tag names stripped incrementally by `SentenceChunker` before TTS synthesis. */
export const THINK_TAG_NAMES: readonly string[] = [
  'think',
  'thinking',
  'thought',
  'reasoning',
  'reasoning_scratchpad',
];

const THINK_NAMES_ALT = THINK_TAG_NAMES.join('|');
const THINK_COMPLETE_BLOCK_RE = new RegExp(`<(${THINK_NAMES_ALT})(?:\\s[^>]*)?>[\\s\\S]*?<\\/\\1>`, 'gi');
const THINK_OPEN_TAG_RE = new RegExp(`<(${THINK_NAMES_ALT})(?:\\s[^>]*)?>`, 'i');
const PARTIAL_OPEN_TAG_TAIL_RE = /<[a-z_]*$/i;
const STREAM_SENTENCE_BOUNDARY_RE = /(?:[.!?]["')\]]*(?:\s+|\n+)|[。！？]["'）】」』]*|\n\s*\n)/g;

/**
 * Incremental `<think>...</think>`-stripping sentence chunker for low-latency
 * streaming sentence-by-sentence TTS synthesis.
 *
 * Handles reasoning tags that straddle chunk deltas (`"<thi"` + `"nk>...</th"`
 * + `"ink>"`), merges short fragments (`< minChars`) into the following sentence,
 * discards unterminated reasoning blocks on `flush()`, and supports instant
 * `reset()` on voice barge-in.
 */
export class SentenceChunker {
  private readonly minChars: number;
  private readonly maxChars: number;
  private buf = '';

  constructor(opts: { minChars?: number; maxChars?: number } = {}) {
    this.minChars = Math.max(1, Math.floor(opts.minChars ?? 20));
    this.maxChars = Math.max(this.minChars, Math.floor(opts.maxChars ?? TTS_CHUNK_CHARS));
  }

  /** True when the chunker currently holds an unclosed `<think>` (or partial tag) buffer. */
  get insideThink(): boolean {
    return THINK_OPEN_TAG_RE.test(this.buf);
  }

  /** Barge-in reset: immediately clear all buffered text and reasoning-tag state. */
  reset(): void {
    this.buf = '';
  }

  /** Absorb one streamed LLM text delta and return every complete sentence ready to speak. */
  feed(delta: string): string[] {
    if (!delta) return [];
    this.buf = (this.buf + delta).replace(THINK_COMPLETE_BLOCK_RE, '');

    // If a reasoning block is currently open, emit any complete sentences BEFORE it,
    // keep the open block buffered until its closing tag arrives.
    const openMatch = THINK_OPEN_TAG_RE.exec(this.buf);
    if (openMatch) {
      const prefix = this.buf.slice(0, openMatch.index);
      const rest = this.buf.slice(openMatch.index);
      const extracted = this.extractSentences(prefix, false);
      this.buf = extracted.remainder + rest;
      return extracted.sentences;
    }

    // Hold a trailing partial `<...` that could be the start of a `<think>` opening tag!
    let heldTail = '';
    let scanTarget = this.buf;
    const partial = PARTIAL_OPEN_TAG_TAIL_RE.exec(this.buf);
    if (partial) {
      const frag = partial[0].slice(1).toLowerCase();
      if (!frag || THINK_TAG_NAMES.some((name) => name.startsWith(frag))) {
        scanTarget = this.buf.slice(0, partial.index);
        heldTail = partial[0];
      }
    }

    const extracted = this.extractSentences(scanTarget, false);
    this.buf = extracted.remainder + heldTail;
    return extracted.sentences;
  }

  /** Drain remaining speakable text at end-of-turn (discarding any unterminated `<think>` block). */
  flush(): string[] {
    let tail = this.buf.replace(THINK_COMPLETE_BLOCK_RE, '');
    this.buf = '';
    const openMatch = THINK_OPEN_TAG_RE.exec(tail);
    if (openMatch) {
      tail = tail.slice(0, openMatch.index);
    }
    const cleaned = tail.replace(/\s+/g, ' ').trim();
    if (!cleaned) return [];
    if (cleaned.length <= this.maxChars) return [cleaned];
    return splitForSpeech(cleaned, this.maxChars, 32);
  }

  private extractSentences(text: string, allowShort: boolean): { sentences: string[]; remainder: string } {
    const out: string[] = [];
    let cur = text;

    for (;;) {
      STREAM_SENTENCE_BOUNDARY_RE.lastIndex = 0;
      let match: RegExpExecArray | null;
      let splitAt = -1;
      while ((match = STREAM_SENTENCE_BOUNDARY_RE.exec(cur)) !== null) {
        const end = match.index + match[0].length;
        const headClean = cur.slice(0, end).replace(/\s+/g, ' ').trim();
        if (allowShort || headClean.length >= this.minChars) {
          splitAt = end;
          break;
        }
      }
      if (splitAt > 0) {
        const piece = cur.slice(0, splitAt).replace(/\s+/g, ' ').trim();
        cur = cur.slice(splitAt);
        if (piece) {
          if (piece.length > this.maxChars) out.push(...splitForSpeech(piece, this.maxChars, 32));
          else out.push(piece);
        }
        continue;
      }
      // Hard-split a run-on clause exceeding maxChars even without terminal punctuation.
      if (cur.length > this.maxChars) {
        const slice = cur.slice(0, this.maxChars);
        const ws = slice.lastIndexOf(' ');
        const cut = ws > this.minChars ? ws : this.maxChars;
        const piece = cur.slice(0, cut).replace(/\s+/g, ' ').trim();
        if (piece) out.push(piece);
        cur = cur.slice(cut).replace(/^\s+/, '');
        continue;
      }
      break;
    }

    return { sentences: out, remainder: cur };
  }
}

/** Concatenate same-format 16-bit PCM WAV buffers into one WAV (headers merged). */
export function concatWav(parts: Buffer[]): Buffer {
  if (!parts.length) throw new Error('No TTS audio chunks to join');
  if (parts.length === 1) {
    const only = parts[0];
    if (only.length < 44 || only.toString('ascii', 0, 4) !== 'RIFF') throw new Error('TTS chunk is not a WAV file');
    return only;
  }
  const dataChunks: Buffer[] = [];
  let header: Buffer | null = null;
  for (const buf of parts) {
    if (buf.length < 44 || buf.toString('ascii', 0, 4) !== 'RIFF') throw new Error('TTS chunk is not a WAV file');
    // Walk chunks to find 'data' (fmt may be followed by LIST etc.).
    let off = 12;
    let dataStart = -1; let dataLen = 0;
    while (off + 8 <= buf.length) {
      const id = buf.toString('ascii', off, off + 4);
      const len = buf.readUInt32LE(off + 4);
      if (id === 'data') { dataStart = off + 8; dataLen = Math.min(len, buf.length - dataStart); break; }
      off += 8 + len + (len % 2);
    }
    if (dataStart < 0) throw new Error('TTS WAV chunk has no data section');
    if (!header) header = buf.subarray(0, dataStart);
    dataChunks.push(buf.subarray(dataStart, dataStart + dataLen));
  }
  const data = Buffer.concat(dataChunks);
  const out = Buffer.concat([Buffer.from(header!), data]);
  out.writeUInt32LE(36 + data.length + (header!.length - 44), 4); // RIFF size
  out.writeUInt32LE(data.length, header!.length - 4);              // data size (the header ends with the data chunk header)
  return out;
}

/** One qwen3-tts-flash request → WAV bytes (the API returns a short-lived URL). */
async function synthesizeChunkWithDashScope(text: string, voice: string, apiKey: string): Promise<Buffer> {
  assertSovereignUrlAllowed(DASHSCOPE_MULTIMODAL_URL, 'speech.synthesizeChunkWithDashScope');
  const response = await axios.post(DASHSCOPE_MULTIMODAL_URL, {
    model: DASHSCOPE_TTS_MODEL,
    input: { text, voice, language_type: 'Auto' }, // Auto = detect; also Chinese/English/German/…
  }, {
    headers: providerAuthHeaders(apiKey, DASHSCOPE_MULTIMODAL_URL, { 'Content-Type': 'application/json' }),
    timeout: 60_000,
  });
  const audioUrl: string | undefined = response.data?.output?.audio?.url;
  const inlineB64: string | undefined = response.data?.output?.audio?.data;
  if (inlineB64) return Buffer.from(inlineB64, 'base64');
  if (!audioUrl) throw new Error(`DashScope ${DASHSCOPE_TTS_MODEL} returned no audio (${JSON.stringify(response.data?.output ?? response.data ?? {}).slice(0, 200)})`);
  const audio = await axios.get(audioUrl, { responseType: 'arraybuffer', timeout: 60_000 });
  return Buffer.from(audio.data);
}

/** Map a voice name (OpenAI-style or DashScope) onto the built-in DashScope voice. */
export function dashScopeVoice(voice?: string): string {
  const v = (voice || '').trim();
  if (!v) return DEFAULT_TTS_VOICE;
  const mapped = OPENAI_VOICE_MAP[v.toLowerCase()];
  return mapped || v;
}

/** How many qwen3-tts-flash requests may be in flight at once when the built-in
 *  DashScope voice synthesizes a long answer (ticket 2774d2b7: the old strict
 *  one-after-the-other loop spent ~14 s per 600-char chunk — a multi-paragraph
 *  answer took 50-130 s end-to-end and the client's 45 s timeout killed the
 *  spinner before any audio played). Concurrency is measured, not guessed: on
 *  2026-10-23 a live 4-wide wave of 590-char chunks answered 200 ×4 while an
 *  8-wide wave drew two 429s — 4 is the safe width for this key. Chunks keep
 *  their TEXT order in the joined audio regardless of completion order. */
const TTS_CHUNK_CONCURRENCY = 4;

/** Progressive synthesis (ticket 2774d2b7): synthesizes the answer's chunks with
 *  bounded concurrency and hands each one to `onChunk` — in TEXT order index —
 *  as soon as it is ready, so a streaming caller can flush audio to the browser
 *  while later chunks are still synthesizing. `onChunk` gets the chunk's TEXT
 *  index and the TOTAL chunk count (a client may play chunks out of completion
 *  order but must concatenate by index). Returns what served. */
export async function synthesizeSpeechProgressively(
  text: string,
  voice: string | undefined,
  opts: {
    dashscopeKey: string;
    /** Ghost chat: the first leg only, self-hosted only, no fallback. */ ghost?: boolean;
    /** SUP-7 telephony: ask the override leg for WAV (PCM the phone path can transcode) instead of mp3. The built-in leg is WAV already. */
    format?: 'mp3' | 'wav';
  },
  onChunk: (part: { index: number; audio: Buffer; mimeType: string }, total: number) => Promise<void> | void,
): Promise<{ delivered: number; model: string; voice: string; mimeType: string }> {
  const input = text.slice(0, 4096);
  const override = await resolveNonChatRole('tts', '/audio/speech');
  const dashscopeKey = sovereignStrictMode() ? '' : (opts.dashscopeKey || '').trim();
  // Ghost gate on the SAME resolution the legs below run on (see the header).
  if (opts.ghost && !ttsSeatPosture(override, dashscopeKey).selfHosted) throw new GhostSpeechRefusedError('tts');
  if (override) {
    try {
      assertSovereignUrlAllowed(override.url, 'speech.textToSpeech');
      const response = await axios.post(override.url, {
        model: override.model,
        input,
        voice: (voice || '').trim() || 'alloy',
        response_format: opts.format === 'wav' ? 'wav' : 'mp3',
      }, {
        headers: providerAuthHeaders(override.apiKey, override.url, { 'Content-Type': 'application/json' }),
        responseType: 'arraybuffer',
        timeout: 60_000,
      });
      const ct = String(response.headers?.['content-type'] || 'audio/mpeg').split(';')[0].trim();
      const audio = Buffer.from(response.data);
      await onChunk({ index: 0, audio, mimeType: ct.startsWith('audio/') ? ct : 'audio/mpeg' }, 1); // one piece — the client plays it alone
      return { delivered: 1, model: override.model, voice: (voice || '').trim() || 'alloy', mimeType: ct.startsWith('audio/') ? ct : 'audio/mpeg' };
    } catch (err: any) {
      if (opts.ghost || !dashscopeKey) throw err;
      logger.warn(`textToSpeech: tts role override "${override.spec}" failed (${err?.message || err}) — falling back to DashScope ${DASHSCOPE_TTS_MODEL}`);
    }
  }
  if (!dashscopeKey) {
    throw new Error('Text-to-speech is not configured on this instance: assign a model to the Text-to-speech seat (Account → Admin → Endpoints → Model roles) or set DASHSCOPE_API_KEY.');
  }
  const dsVoice = dashScopeVoice(voice);
  const chunks = splitForSpeech(input);
  if (!chunks.length) throw new Error('Nothing to speak');
  let delivered = 0;
  let next = 0; // TEXT order — the emitted index the client concatenates by
  let firstErr: Error | null = null;
  const worker = async () => {
    while (true) {
      const i = next++;
      if (i >= chunks.length || firstErr) return;
      try {
        const audio = await synthesizeChunkWithDashScope(chunks[i], dsVoice, dashscopeKey);
        await onChunk({ index: i, audio, mimeType: 'audio/wav' }, chunks.length);
        delivered++;
      } catch (err: any) {
        // First failure stops the line (a 429 usually throttles the rest of the
        // wave too): record it, let the other workers drain their in-flight
        // chunks, then surface it after the loop.
        if (!firstErr) firstErr = err instanceof Error ? err : new Error(String(err));
        return;
      }
    }
  };
  await Promise.all(Array.from({ length: Math.min(TTS_CHUNK_CONCURRENCY, chunks.length) }, worker));
  if (delivered === 0) {
    // Nothing arrived at all — the whole request failed; the caller reports it.
    throw firstErr ?? new Error('Text-to-speech produced no audio');
  }
  if (firstErr) {
    // Partial answer: what already arrived has been handed to onChunk; surface
    // the tail failure (flagged partial) so the caller can end the stream with
    // an error line instead of a silent short read.
    const partial = new Error(`Text-to-speech delivered ${delivered} of ${chunks.length} parts; the rest failed (${(firstErr as Error).message})`);
    (partial as Error & { partial?: boolean }).partial = true;
    throw partial;
  }
  return { delivered: chunks.length, model: DASHSCOPE_TTS_MODEL, voice: dsVoice, mimeType: 'audio/wav' };
}

export async function textToSpeech(text: string, voice?: string, opts?: { ghost?: boolean; format?: 'mp3' | 'wav' }): Promise<SpeechAudio> {
  const parts: (Buffer | undefined)[] = [];
  const { model, voice: usedVoice, mimeType } = await synthesizeSpeechProgressively(
    text,
    voice,
    { dashscopeKey: externalProviderEnvKey('DASHSCOPE_API_KEY') || '', ...(opts?.ghost ? { ghost: true } : {}), ...(opts?.format ? { format: opts.format } : {}) },
    (part) => { parts[part.index] = part.audio; },
  );
  const filled = parts.filter((p): p is Buffer => !!p);
  // Override leg: exactly one mp3 piece that plays alone; built-in leg: join the WAV chunks in text order.
  const audio = mimeType === 'audio/wav' ? concatWav(filled) : filled[0];
  return { audio, mimeType, model, voice: usedVoice };
}

export default { transcribeAudio, textToSpeech, sttConfigured };

/**
 * Full-Duplex Browser Realtime Voice WebSocket Server (SOTA Phase 4C).
 *
 *   wss://digby.ai/api/digby/voice/realtime/ws
 *
 * Architecture:
 *   - Browser streams raw 16 kHz mono 16-bit signed LE PCM frames (binary WS
 *     frames) or JSON `{ type: 'audio_chunk', base64 }` / `{ type: 'commit' }`
 *     / `{ type: 'barge_in' }` / `{ type: 'config', voice?, chatId?, ghost? }`.
 *   - Server runs an adaptive-floor PCM16 energy VAD (`Pcm16TurnDetector`):
 *       1. On speech onset during assistant TTS playback, triggers immediate
 *          barge-in: aborts the in-flight LLM/TTS turn and emits `{ type: 'barge_in' }`
 *          so the client flushes queued audio immediately.
 *       2. On silence endpoint (or explicit `commit`), wraps PCM16 in WAV,
 *          transcribes via `transcribeAudio` (respecting `ghost`), generates a
 *          low-latency conversational reply, and streams TTS audio sentences
 *          progressively via `synthesizeSpeechProgressively` (`audio_chunk` frames).
 *
 * Security invariants:
 *   - Authenticates BEFORE completing the WebSocket handshake via:
 *       1. `Authorization: Bearer <jwt>`
 *       2. HttpOnly `cm_access` cookie (same-origin browser WS sends it automatically)
 *       3. `Sec-WebSocket-Protocol: digby-voice.v1, digby-auth.<jwt>`
 *     Never accepts tokens in URL query parameters.
 *   - Rejects child accounts (`isChild`) and unauthorized upgrades with 401/403.
 *   - Caps live connections per process (`MAX_VOICE_SESSIONS_PER_PROCESS`) and
 *     enforces an idle disconnect timeout.
 */

import type { IncomingMessage, Server } from 'http';
import type { Duplex } from 'stream';
import { WebSocketServer } from 'ws';

export const VOICE_REALTIME_WS_PATH_RE =
  /^\/api\/digby\/voice\/realtime\/ws\/?(?:\?.*)?$/i;

export const VOICE_SUBPROTOCOL = 'digby-voice.v1';
const MAX_VOICE_SESSIONS_PER_PROCESS = 200;
const MAX_PAYLOAD_BYTES = 4 * 1024 * 1024;
const IDLE_TIMEOUT_MS = 10 * 60_000;
const DEFAULT_SAMPLE_RATE = 16_000;
const MAX_HISTORY_TURNS = 16;

// ── PCM16 Helpers & Adaptive Energy VAD ──────────────────────────────────────

export function pcm16Rms(buf: Buffer): number {
  const sampleCount = Math.floor(buf.length / 2);
  if (sampleCount <= 0) return 0;
  let sumSq = 0;
  for (let i = 0; i < sampleCount; i++) {
    const sample = buf.readInt16LE(i * 2) / 32768;
    sumSq += sample * sample;
  }
  return Math.sqrt(sumSq / sampleCount);
}

/** Wrap raw mono 16-bit signed LE PCM bytes in a standard 44-byte RIFF/WAVE header. */
export function pcm16ToWav(pcm: Buffer, sampleRate = DEFAULT_SAMPLE_RATE): Buffer {
  const channels = 1;
  const bitsPerSample = 16;
  const byteRate = sampleRate * channels * (bitsPerSample / 8);
  const blockAlign = channels * (bitsPerSample / 8);
  const header = Buffer.alloc(44);
  header.write('RIFF', 0, 4, 'ascii');
  header.writeUInt32LE(36 + pcm.length, 4);
  header.write('WAVE', 8, 4, 'ascii');
  header.write('fmt ', 12, 4, 'ascii');
  header.writeUInt32LE(16, 16); // PCM fmt chunk size
  header.writeUInt16LE(1, 20); // AudioFormat = PCM
  header.writeUInt16LE(channels, 22);
  header.writeUInt32LE(sampleRate, 24);
  header.writeUInt32LE(byteRate, 28);
  header.writeUInt16LE(blockAlign, 32);
  header.writeUInt16LE(bitsPerSample, 34);
  header.write('data', 36, 4, 'ascii');
  header.writeUInt32LE(pcm.length, 40);
  return Buffer.concat([header, pcm]);
}

export type PcmVadEvent =
  | { type: 'speech_start'; rms: number }
  | { type: 'speaking'; speechMs: number; rms: number }
  | { type: 'turn_end'; pcm: Buffer; speechMs: number; reason: 'silence' | 'max_length' | 'manual' }
  | null;

export interface PcmVadOptions {
  sampleRate?: number;
  minRms?: number;
  floorFactor?: number;
  speechStartMs?: number;
  endSilenceMs?: number;
  minUtteranceMs?: number;
  maxUtteranceMs?: number;
}

const LEAD_IN_MAX_CHUNKS = 10;

export class Pcm16TurnDetector {
  private floor = 0.008;
  private framesSeen = 0;
  private inSpeech = false;
  private speechRunMs = 0;
  private silenceRunMs = 0;
  private speechMs = 0;
  private totalMs = 0;
  private chunks: Buffer[] = [];
  private lead: Buffer[] = [];
  private readonly o: Required<PcmVadOptions>;

  constructor(opts: PcmVadOptions = {}) {
    this.o = {
      sampleRate: opts.sampleRate ?? DEFAULT_SAMPLE_RATE,
      minRms: opts.minRms ?? 0.018,
      floorFactor: opts.floorFactor ?? 2.4,
      speechStartMs: opts.speechStartMs ?? 120,
      endSilenceMs: opts.endSilenceMs ?? 650,
      minUtteranceMs: opts.minUtteranceMs ?? 240,
      maxUtteranceMs: opts.maxUtteranceMs ?? 30_000,
    };
  }

  get speaking(): boolean {
    return this.inSpeech;
  }

  reset(): void {
    this.inSpeech = false;
    this.speechRunMs = 0;
    this.silenceRunMs = 0;
    this.speechMs = 0;
    this.totalMs = 0;
    this.chunks = [];
    this.lead = [];
  }

  /** Force-commit whatever audio has been buffered so far (e.g., push-to-talk release). */
  commit(): PcmVadEvent {
    if (!this.chunks.length) return null;
    const pcm = Buffer.concat(this.chunks);
    const speechMs = this.speechMs;
    this.reset();
    if (pcm.length < 320) return null;
    return { type: 'turn_end', pcm, speechMs, reason: 'manual' };
  }

  push(pcmChunk: Buffer): PcmVadEvent {
    if (!pcmChunk || pcmChunk.length < 2) return null;
    const samples = Math.floor(pcmChunk.length / 2);
    const chunkMs = Math.max(1, Math.round((samples / this.o.sampleRate) * 1000));
    const level = pcm16Rms(pcmChunk);
    this.framesSeen += 1;
    const isSpeech = level >= this.o.minRms && level >= this.floor * this.o.floorFactor;
    if (!isSpeech) {
      this.floor = this.framesSeen < 20
        ? Math.max(0.004, this.floor * 0.8 + level * 0.2)
        : Math.max(0.004, this.floor * 0.95 + level * 0.05);
    }

    if (!this.inSpeech) {
      this.lead.push(pcmChunk);
      if (this.lead.length > LEAD_IN_MAX_CHUNKS) this.lead.shift();
      if (isSpeech) {
        this.speechRunMs += chunkMs;
        if (this.speechRunMs >= this.o.speechStartMs) {
          this.inSpeech = true;
          this.speechMs = this.speechRunMs;
          this.silenceRunMs = 0;
          this.chunks = [...this.lead];
          this.totalMs = this.chunks.reduce((acc, b) => acc + Math.round((Math.floor(b.length / 2) / this.o.sampleRate) * 1000), 0);
          this.lead = [];
          return { type: 'speech_start', rms: level };
        }
      } else {
        this.speechRunMs = 0;
      }
      return null;
    }

    this.chunks.push(pcmChunk);
    this.totalMs += chunkMs;
    if (isSpeech) {
      this.speechMs += chunkMs;
      this.silenceRunMs = 0;
    } else {
      this.silenceRunMs += chunkMs;
    }

    const ended = this.silenceRunMs >= this.o.endSilenceMs;
    const tooLong = this.totalMs >= this.o.maxUtteranceMs;
    if (ended || tooLong) {
      const pcm = Buffer.concat(this.chunks);
      const speechMs = this.speechMs;
      this.reset();
      if (speechMs < this.o.minUtteranceMs) return null;
      return {
        type: 'turn_end',
        pcm,
        speechMs,
        reason: tooLong && !ended ? 'max_length' : 'silence',
      };
    }

    return isSpeech ? { type: 'speaking', speechMs: this.speechMs, rms: level } : null;
  }
}

// ── Auth Extraction (Zero Query-Param Token Leaks) ───────────────────────────

function parseCookie(cookieHeader: string | undefined, name: string): string | null {
  if (!cookieHeader) return null;
  for (const part of cookieHeader.split(';')) {
    const idx = part.indexOf('=');
    if (idx <= 0) continue;
    if (part.slice(0, idx).trim() === name) {
      const raw = part.slice(idx + 1).trim();
      try { return decodeURIComponent(raw); } catch { return raw; }
    }
  }
  return null;
}

export function extractVoiceRealtimeToken(req: Pick<IncomingMessage, 'headers'>): {
  token: string | null;
  subprotocol: string | null;
  source: 'bearer' | 'cookie' | 'subprotocol' | null;
} {
  const protoHeader = typeof req.headers['sec-websocket-protocol'] === 'string'
    ? req.headers['sec-websocket-protocol']
    : '';
  const protos = protoHeader.split(',').map((s) => s.trim()).filter(Boolean);
  const subprotocol = protos.includes(VOICE_SUBPROTOCOL) ? VOICE_SUBPROTOCOL : null;

  const authHeader = typeof req.headers.authorization === 'string' ? req.headers.authorization : '';
  const bearer = /^Bearer\s+(\S+)$/i.exec(authHeader);
  if (bearer) return { token: bearer[1].trim(), subprotocol, source: 'bearer' };

  const protoAuth = protos.find((p) => p.startsWith('digby-auth.'));
  if (protoAuth) {
    const tok = protoAuth.slice('digby-auth.'.length).trim();
    if (tok) return { token: tok, subprotocol, source: 'subprotocol' };
  }

  const cookieToken = parseCookie(req.headers.cookie, 'cm_access');
  if (cookieToken) return { token: cookieToken, subprotocol, source: 'cookie' };

  return { token: null, subprotocol, source: null };
}

/**
 * Verify WebSocket `Origin` header for cookie-authenticated browser handshakes
 * to defend against Cross-Site WebSocket Hijacking (CSWSH).
 */
export function isAllowedVoiceWsOrigin(req: Pick<IncomingMessage, 'headers'>): boolean {
  const rawOrigin = typeof req.headers.origin === 'string' ? req.headers.origin.trim() : '';
  if (!rawOrigin) return false;
  let parsed: URL;
  try {
    parsed = new URL(rawOrigin);
  } catch {
    return false;
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return false;

  const configured = [
    process.env.SELFHOST_PUBLIC_URL,
    process.env.FRONTEND_URL,
  ]
    .filter((v): v is string => typeof v === 'string' && v.trim().length > 0)
    .flatMap((v) => v.split(','))
    .map((s) => s.trim())
    .filter(Boolean);

  for (const entry of configured) {
    try {
      if (new URL(entry).origin.toLowerCase() === parsed.origin.toLowerCase()) return true;
    } catch { /* ignore invalid env entry */ }
  }

  const reqHost = typeof req.headers.host === 'string' ? req.headers.host.trim().toLowerCase() : '';
  if (reqHost && parsed.host.toLowerCase() === reqHost) return true;

  return false;
}

// ── Realtime Voice Socket Session ────────────────────────────────────────────

export interface VoiceRealtimeSocket {
  send(data: string): void;
  close(code?: number, reason?: string): void;
  on(event: 'message', fn: (data: Buffer | string, isBinary?: boolean) => void): void;
  on(event: 'close', fn: () => void): void;
  on(event: 'error', fn: (err: Error) => void): void;
}

export interface VoiceRealtimeDeps {
  transcribe?: (wav: Buffer, opts: { ghost: boolean }) => Promise<string>;
  generateReply?: (
    history: Array<{ role: 'user' | 'assistant'; content: string }>,
    opts: { userId: string; ghost: boolean; signal: AbortSignal },
  ) => Promise<string>;
  synthesize?: (
    text: string,
    opts: { voice?: string; ghost: boolean; signal: AbortSignal },
    onChunk: (part: { index: number; audio: Buffer; mimeType: string }, total: number) => Promise<void> | void,
  ) => Promise<void>;
  /** Optional quota + DLP preflight override for unit tests. */
  checkQuotaAndDlp?: (
    userId: string,
    text: string,
  ) => Promise<{ ok: true; text: string; orgId?: string | null; dlpPolicy?: any } | { ok: false; code: string; message: string }>;
  vadOptions?: PcmVadOptions;
}

let activeVoiceSessions = 0;
let voiceRealtimeWsAttached = false;

export function getActiveVoiceSessionCount(): number {
  return activeVoiceSessions;
}

export function isVoiceRealtimeWsAttached(): boolean {
  return voiceRealtimeWsAttached;
}

async function defaultTranscribe(wav: Buffer, opts: { ghost: boolean }): Promise<string> {
  const { transcribeAudio } = await import('./speech');
  return transcribeAudio(wav, 'realtime.wav', 'audio/wav', {
    ghost: opts.ghost,
  });
}

async function defaultCheckQuotaAndDlp(
  userId: string,
  text: string,
): Promise<{ ok: true; text: string; orgId?: string | null; dlpPolicy?: any } | { ok: false; code: string; message: string }> {
  let orgId: string | null = null;
  try {
    const { guardOrgSend } = await import('./org/org-quota.service');
    const guard = await guardOrgSend(userId);
    orgId = guard?.organizationId ?? null;
  } catch (err: any) {
    const name = String(err?.name || '');
    if (
      name === 'OrgQuotaExceededError' ||
      name === 'SpendCapReachedError' ||
      name === 'EmailVerificationRequiredError' ||
      name === 'BillingAdmissionRefusedError'
    ) {
      return { ok: false, code: 'quota_exceeded', message: err?.message || 'Usage limit reached for this account.' };
    }
  }
  try {
    if (!orgId) {
      const { orgForUser } = await import('./org/org-quota.service');
      orgId = (await orgForUser(userId))?.id ?? null;
    }
    if (orgId) {
      const { getOrgDlpPolicy, applyDlpEgress } = await import('./platform/dlp-egress');
      const policy = await getOrgDlpPolicy(orgId);
      if (policy.mode !== 'off') {
        const scanned = applyDlpEgress(text, policy);
        if (scanned.action === 'blocked') {
          return { ok: false, code: 'dlp_policy_blocked', message: scanned.reason || 'Blocked by organization DLP policy.' };
        }
        return { ok: true, text: scanned.text, orgId, dlpPolicy: policy };
      }
      return { ok: true, text, orgId, dlpPolicy: policy };
    }
  } catch {
    return { ok: false, code: 'dlp_unavailable', message: 'Organization DLP policy check temporarily unavailable.' };
  }
  return { ok: true, text, orgId: null, dlpPolicy: null };
}

async function generateGhostSelfHostedReply(
  messages: Array<{ role: 'system' | 'user' | 'assistant'; content: string }>,
  userId: string,
  signal: AbortSignal,
): Promise<string> {
  const { GhostSpeechRefusedError } = await import('./speech');
  const { resolveProviderForRun, runModelTurn } = await import('./coding/coding-model');
  const { resolveGhostEndpointForRun } = await import('./model-endpoints/ghost-endpoint.service');
  const { getModelRoleOverrides } = await import('./model-endpoints/model-roles.service');
  const { isSelfHostedModelHost } = await import('../../config/model-profile');

  const ghost = await resolveGhostEndpointForRun().catch(() => null);
  let spec = ghost?.spec || '';
  if (!spec) {
    const overrides = await getModelRoleOverrides().catch(() => null);
    spec = (overrides as Record<string, string> | null)?.chat_orchestrator
      || (overrides as Record<string, string> | null)?.utility_fast
      || '';
  }
  if (!spec) {
    throw new GhostSpeechRefusedError('tts');
  }
  const provider = await resolveProviderForRun(spec, userId, { fastSeat: true }).catch(() => null);
  let hostSelfHosted = false;
  if (provider?.url) {
    try { hostSelfHosted = isSelfHostedModelHost(new URL(provider.url).hostname); } catch { hostSelfHosted = false; }
  }
  if (!provider || !hostSelfHosted) {
    throw new GhostSpeechRefusedError('tts');
  }
  const turn = await runModelTurn(
    provider,
    messages,
    undefined,
    {},
    18_000,
    () => signal.aborted,
  );
  if (signal.aborted) return '';
  return String(turn.content ?? '');
}

async function defaultGenerateReply(
  history: Array<{ role: 'user' | 'assistant'; content: string }>,
  opts: { userId: string; ghost: boolean; signal: AbortSignal },
): Promise<string> {
  if (opts.signal.aborted) return '';
  const systemPrompt = [
    'You are Digby in a live, natural spoken voice conversation.',
    'Respond concisely in 1 to 3 clear conversational sentences suitable for text-to-speech.',
    'Avoid markdown formatting, bullet lists, code fences, raw URLs, or UUIDs.',
    'Answer directly and helpfully in the same language the user spoke.',
  ].join(' ');
  const messages: Array<{ role: 'system' | 'user' | 'assistant'; content: string }> = [
    { role: 'system', content: systemPrompt },
    ...history.slice(-MAX_HISTORY_TURNS),
  ];

  let rawContent = '';
  if (opts.ghost) {
    // Hard privacy invariant: Ghost live voice NEVER calls cloud utilityLLM.
    rawContent = await generateGhostSelfHostedReply(messages, opts.userId, opts.signal);
  } else {
    const { utilityLLM } = await import('../../utils/utility-llm');
    const llmPromise = utilityLLM(messages as any, {
      maxTokens: 320,
      temperature: 0.4,
      timeout: 18_000,
      contentOnly: true,
    });
    const res = await new Promise<Awaited<typeof llmPromise> | null>((resolve, reject) => {
      if (opts.signal.aborted) { resolve(null); return; }
      const onAbort = () => resolve(null);
      opts.signal.addEventListener('abort', onAbort, { once: true });
      llmPromise.then(
        (v) => { opts.signal.removeEventListener('abort', onAbort); resolve(v); },
        (e) => { opts.signal.removeEventListener('abort', onAbort); reject(e); },
      );
    });
    if (!res || opts.signal.aborted) return '';
    rawContent = String(res.content ?? '');
    // Record metered voice turn spend attribution (billUserId) for org spend budgets & chargeback.
    try {
      const { recordLoopMetric, LOOP_METRIC_KINDS } = await import('./platform/loop-metrics.service');
      const inChars = messages.reduce((n, m) => n + m.content.length, 0);
      const estCostUsd = ((inChars / 4) * 0.15 + (rawContent.length / 4) * 0.6) / 1_000_000;
      recordLoopMetric({
        kind: LOOP_METRIC_KINDS.RUN_SPEND,
        sessionId: `chatless-voice:${opts.userId}`,
        value: Number(estCostUsd.toFixed(6)),
        unit: 'usd',
        meta: { billUserId: opts.userId, surface: 'voice_realtime', profile: 'voice' },
      });
    } catch { /* telemetry best-effort */ }
  }

  if (opts.signal.aborted) return '';
  return rawContent
    .replace(/[*_`#>]+/g, '')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 1200);
}

async function defaultSynthesize(
  text: string,
  opts: { voice?: string; ghost: boolean; signal: AbortSignal },
  onChunk: (part: { index: number; audio: Buffer; mimeType: string }, total: number) => Promise<void> | void,
): Promise<void> {
  const { synthesizeSpeechProgressively } = await import('./speech');
  const dashscopeKey = (process.env.DASHSCOPE_API_KEY || '').trim();
  await synthesizeSpeechProgressively(
    text,
    opts.voice,
    { dashscopeKey, ghost: opts.ghost },
    async (part, total) => {
      if (opts.signal.aborted) return;
      await onChunk(part, total);
    },
  );
}

export function bridgeVoiceRealtimeSocket(
  ws: VoiceRealtimeSocket,
  userId: string,
  deps: VoiceRealtimeDeps = {},
): void {
  activeVoiceSessions += 1;
  let closed = false;
  let sampleRate = DEFAULT_SAMPLE_RATE;
  let voice: string | undefined;
  let ghost = false;
  let boundChatId: string | null = null;
  let vad = new Pcm16TurnDetector({ sampleRate, ...deps.vadOptions });
  const history: Array<{ role: 'user' | 'assistant'; content: string }> = [];
  let activeTurn: { id: number; ac: AbortController } | null = null;
  let turnSeq = 0;

  const transcribe = deps.transcribe ?? defaultTranscribe;
  const generateReply = deps.generateReply ?? defaultGenerateReply;
  const synthesize = deps.synthesize ?? defaultSynthesize;
  const checkQuotaAndDlp = deps.checkQuotaAndDlp ?? (deps.generateReply ? undefined : defaultCheckQuotaAndDlp);

  const persistVoiceTurn = async (userText: string, assistantText: string) => {
    if (ghost || !boundChatId) return;
    try {
      const prisma = (await import('../../config/database')).default;
      const owned = await prisma.crossModelChat.findFirst({
        where: { id: boundChatId, userId, ghostMode: false },
        select: { id: true },
      });
      if (!owned) return;
      const now = Date.now();
      await prisma.crossModelMessage.createMany({
        data: [
          { chatId: boundChatId, role: 'user', content: userText, metadata: { origin: 'voice_realtime' } as any, createdAt: new Date(now) },
          { chatId: boundChatId, role: 'assistant', content: assistantText, metadata: { origin: 'voice_realtime' } as any, createdAt: new Date(now + 1) },
        ],
      });
      await prisma.crossModelChat.update({ where: { id: boundChatId }, data: { updatedAt: new Date(now + 1), lastHumanActivityAt: new Date(now) } });
    } catch { /* best-effort transcript persistence */ }
  };

  const safeSend = (payload: Record<string, unknown>) => {
    if (closed) return;
    try {
      ws.send(JSON.stringify(payload));
    } catch {
      // Ignore send error on closing socket
    }
  };

  let idleTimer: ReturnType<typeof setTimeout> | null = null;
  const bumpIdle = () => {
    if (idleTimer) clearTimeout(idleTimer);
    idleTimer = setTimeout(() => {
      safeSend({ type: 'error', code: 'idle_timeout', message: 'Voice session timed out due to inactivity.' });
      ws.close(1000, 'idle timeout');
    }, IDLE_TIMEOUT_MS);
    idleTimer.unref?.();
  };
  bumpIdle();

  const triggerBargeIn = (reason: 'speech' | 'client') => {
    if (!activeTurn) return;
    activeTurn.ac.abort();
    activeTurn = null;
    safeSend({ type: 'barge_in', reason });
  };

  const cleanup = () => {
    if (closed) return;
    closed = true;
    activeVoiceSessions = Math.max(0, activeVoiceSessions - 1);
    if (idleTimer) {
      clearTimeout(idleTimer);
      idleTimer = null;
    }
    if (activeTurn) {
      activeTurn.ac.abort();
      activeTurn = null;
    }
  };

  const executeUserUtterance = async (rawText: string, myId: number, ac: AbortController) => {
    let userText = rawText.trim();
    if (!userText) {
      safeSend({ type: 'state', state: 'listening', turnId: myId });
      return;
    }
    let dlpPolicy: any = null;
    if (checkQuotaAndDlp) {
      const pre = await checkQuotaAndDlp(userId, userText);
      if (closed || ac.signal.aborted) return;
      if (!pre.ok) {
        safeSend({ type: 'error', code: pre.code, message: pre.message });
        safeSend({ type: 'state', state: 'listening', turnId: myId });
        return;
      }
      userText = pre.text;
      dlpPolicy = pre.dlpPolicy ?? null;
    }
    history.push({ role: 'user', content: userText });
    if (history.length > MAX_HISTORY_TURNS) history.splice(0, history.length - MAX_HISTORY_TURNS);
    safeSend({ type: 'transcript', role: 'user', text: userText, turnId: myId });

    let reply = (await generateReply(history, { userId, ghost, signal: ac.signal })).trim();
    if (closed || ac.signal.aborted) return;
    if (!reply) {
      safeSend({ type: 'state', state: 'listening', turnId: myId });
      return;
    }
    if (dlpPolicy && dlpPolicy.mode !== 'off') {
      const { applyDlpEgress } = await import('./platform/dlp-egress');
      const scanned = applyDlpEgress(reply, dlpPolicy);
      if (scanned.action === 'blocked') {
        safeSend({ type: 'error', code: 'dlp_policy_blocked', message: scanned.reason || 'Response blocked by organization DLP policy.' });
        safeSend({ type: 'state', state: 'listening', turnId: myId });
        return;
      }
      if (scanned.action === 'redacted') reply = scanned.text;
    }
    history.push({ role: 'assistant', content: reply });
    if (history.length > MAX_HISTORY_TURNS) history.splice(0, history.length - MAX_HISTORY_TURNS);
    void persistVoiceTurn(userText, reply);
    safeSend({ type: 'transcript', role: 'assistant', text: reply, turnId: myId });
    safeSend({ type: 'state', state: 'speaking', turnId: myId });

    await synthesize(
      reply,
      { voice, ghost, signal: ac.signal },
      async (part, total) => {
        if (closed || ac.signal.aborted) return;
        safeSend({
          type: 'audio_chunk',
          turnId: myId,
          seq: part.index,
          total,
          mimeType: part.mimeType,
          base64: part.audio.toString('base64'),
        });
      },
    );
    if (closed || ac.signal.aborted) return;
    safeSend({ type: 'turn_complete', turnId: myId, text: reply });
    safeSend({ type: 'state', state: 'listening', turnId: myId });
  };

  const runTurnFromPcm = async (pcm: Buffer) => {
    if (closed) return;
    if (activeTurn) {
      activeTurn.ac.abort();
      activeTurn = null;
    }
    const myId = ++turnSeq;
    const ac = new AbortController();
    activeTurn = { id: myId, ac };
    safeSend({ type: 'state', state: 'thinking', turnId: myId });

    try {
      const wav = pcm16ToWav(pcm, sampleRate);
      const userText = (await transcribe(wav, { ghost })).trim();
      if (closed || ac.signal.aborted) return;
      await executeUserUtterance(userText, myId, ac);
    } catch (err: any) {
      if (closed || ac.signal.aborted) return;
      safeSend({
        type: 'error',
        code: err?.name === 'GhostSpeechRefusedError' ? 'ghost_speech_refused' : 'turn_failed',
        message: String(err?.message ?? err).slice(0, 300),
      });
      safeSend({ type: 'state', state: 'listening', turnId: myId });
    } finally {
      if (activeTurn?.id === myId) {
        activeTurn = null;
      }
    }
  };

  const handlePcmFrame = (pcm: Buffer) => {
    const ev = vad.push(pcm);
    if (!ev) return;
    if (ev.type === 'speech_start') {
      if (activeTurn) triggerBargeIn('speech');
      safeSend({ type: 'speech_start', rms: Number(ev.rms.toFixed(4)) });
    } else if (ev.type === 'turn_end') {
      void runTurnFromPcm(ev.pcm);
    }
  };

  ws.on('close', cleanup);
  ws.on('error', cleanup);

  ws.on('message', (raw, isBinary) => {
    if (closed) return;
    bumpIdle();
    // Binary frame = raw PCM16 mono LE audio chunk.
    if (isBinary || (Buffer.isBuffer(raw) && raw.length > 0 && raw[0] !== 0x7b /* '{' */)) {
      const buf = Buffer.isBuffer(raw) ? raw : Buffer.from(raw);
      handlePcmFrame(buf);
      return;
    }

    const text = typeof raw === 'string' ? raw : raw.toString('utf8');
    let msg: Record<string, any>;
    try {
      msg = JSON.parse(text);
    } catch {
      safeSend({ type: 'error', code: 'bad_json', message: 'Invalid JSON frame' });
      return;
    }
    if (!msg || typeof msg !== 'object') return;

    switch (msg.type) {
      case 'ping':
        safeSend({ type: 'pong', ts: Date.now() });
        return;
      case 'config': {
        if (typeof msg.voice === 'string' && msg.voice.trim()) voice = msg.voice.trim().slice(0, 64);
        if (typeof msg.ghost === 'boolean') ghost = msg.ghost;
        if (typeof msg.chatId === 'string') {
          const cid = msg.chatId.trim();
          boundChatId = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(cid) ? cid : null;
        }
        if (typeof msg.sampleRate === 'number' && msg.sampleRate >= 8000 && msg.sampleRate <= 48000) {
          sampleRate = Math.round(msg.sampleRate);
          vad = new Pcm16TurnDetector({ sampleRate, ...deps.vadOptions });
        }
        safeSend({ type: 'configured', sampleRate, voice: voice ?? null, ghost, chatId: boundChatId });
        return;
      }
      case 'audio_chunk': {
        if (typeof msg.base64 === 'string' && msg.base64) {
          handlePcmFrame(Buffer.from(msg.base64, 'base64'));
        }
        return;
      }
      case 'commit': {
        const ev = vad.commit();
        if (ev && ev.type === 'turn_end') {
          void runTurnFromPcm(ev.pcm);
        }
        return;
      }
      case 'barge_in':
        triggerBargeIn('client');
        vad.reset();
        return;
      case 'text': {
        // Optional text injection mid-voice session (e.g., accessibility or hybrid chat).
        const t = typeof msg.text === 'string' ? msg.text.trim().slice(0, 2000) : '';
        if (!t) return;
        const myId = ++turnSeq;
        if (activeTurn) activeTurn.ac.abort();
        const ac = new AbortController();
        activeTurn = { id: myId, ac };
        safeSend({ type: 'state', state: 'thinking', turnId: myId });
        void (async () => {
          try {
            await executeUserUtterance(t, myId, ac);
          } catch (err: any) {
            if (!closed && !ac.signal.aborted) {
              safeSend({
                type: 'error',
                code: err?.name === 'GhostSpeechRefusedError' ? 'ghost_speech_refused' : 'turn_failed',
                message: String(err?.message ?? err).slice(0, 300),
              });
              safeSend({ type: 'state', state: 'listening', turnId: myId });
            }
          } finally {
            if (activeTurn?.id === myId) activeTurn = null;
          }
        })();
        return;
      }
      default:
        safeSend({ type: 'error', code: 'unknown_type', message: `Unsupported message type: ${String(msg.type)}` });
    }
  });

  safeSend({ type: 'ready', protocol: VOICE_SUBPROTOCOL, sampleRate, state: 'listening' });
}

function rejectUpgrade(socket: Duplex, statusCode: number, statusText: string): void {
  try {
    socket.write(`HTTP/1.1 ${statusCode} ${statusText}\r\nConnection: close\r\nContent-Length: 0\r\n\r\n`);
  } catch {
    // Ignore write failure on already-closed socket
  }
  socket.destroy();
}

/**
 * Attach the Full-Duplex Browser Realtime Voice WebSocket server to the HTTP server.
 * Only claims `/api/digby/voice/realtime/ws`; all other upgrade paths pass through.
 */
export function attachVoiceRealtimeWsServer(
  httpServer: Server,
  opts: {
    verifyToken?: (token: string) => { userId: string; isChild?: boolean } | null;
    deps?: VoiceRealtimeDeps;
  } = {},
): WebSocketServer {
  const wss = new WebSocketServer({
    noServer: true,
    maxPayload: MAX_PAYLOAD_BYTES,
    handleProtocols: (protocols) => (protocols.has(VOICE_SUBPROTOCOL) ? VOICE_SUBPROTOCOL : false),
  });
  voiceRealtimeWsAttached = true;

  const verify =
    opts.verifyToken ??
    ((token: string) => {
      try {
        // eslint-disable-next-line @typescript-eslint/no-var-requires
        const { verifyAccessToken } = require('../../utils/jwt') as typeof import('../../utils/jwt');
        const payload = verifyAccessToken(token);
        return payload && typeof payload.userId === 'string' && payload.userId
          ? { userId: payload.userId, isChild: Boolean((payload as any).isChild) }
          : null;
      } catch {
        return null;
      }
    });

  httpServer.on('upgrade', (req: IncomingMessage, socket: Duplex, head: Buffer) => {
    const url = req.url ?? '';
    if (!VOICE_REALTIME_WS_PATH_RE.test(url)) return;

    if (activeVoiceSessions >= MAX_VOICE_SESSIONS_PER_PROCESS) {
      rejectUpgrade(socket, 503, 'Service Unavailable');
      return;
    }

    const { token, source } = extractVoiceRealtimeToken(req);
    if (!token) {
      rejectUpgrade(socket, 401, 'Unauthorized');
      return;
    }
    if (source === 'cookie' && !isAllowedVoiceWsOrigin(req)) {
      rejectUpgrade(socket, 403, 'Forbidden');
      return;
    }
    const auth = verify(token);
    if (!auth || !auth.userId) {
      rejectUpgrade(socket, 401, 'Unauthorized');
      return;
    }
    if (auth.isChild) {
      rejectUpgrade(socket, 403, 'Forbidden');
      return;
    }

    wss.handleUpgrade(req, socket, head, (ws) => {
      bridgeVoiceRealtimeSocket(ws as unknown as VoiceRealtimeSocket, auth.userId, opts.deps);
    });
  });

  void import('../../utils/logger')
    .then((m) => m.default.info('✅ Browser Realtime Voice WebSocket server attached (/api/digby/voice/realtime/ws)'))
    .catch(() => undefined);
  return wss;
}

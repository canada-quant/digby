/**
 * DigbyController — the UX beacon, speech (transcribe, TTS, the ghost-speech posture) and image / video
 * generation handlers. Split out of digby.controller.ts (SEC-10, 2026-11-20; a pure move); mixed onto
 * DigbyController there.
 */

import { Request, Response, NextFunction } from 'express';
import digbyService from './digby.service';
import { recordLoopMetric, LOOP_METRIC_KINDS } from './platform/loop-metrics.service';
import { STREAM_BEACON_EVENTS, allowStreamBeacon } from './chat-agent/stream-drops';
import { hashedClientKey } from '../../middleware/rate-limit-paths';
import logger from '../../utils/logger';
import prisma from '../../config/database';
import { chatReadAccessGranted } from './chat-agent/chat-gate';
import { isGhostChatRow } from './chat-agent/ghost-runtime';
// Compute policy (2026-09-26, branch cp/harness): DIG DEEPER (escalationOf →
// the next rung on a persisted assistant message), the DepthBudget refusal of
// the next rung, the early SSE header flush switch and the UX beacon endpoint.
import { uxBeaconDisabled } from './chat-agent/compute-policy-wiring';
import { GUEST_SESSION_ID_RE, SESSION_COOKIE } from './digby-controller.shared';
import { externalProviderEnvKey } from './platform/sovereign-strict';

// ── Speech in a ghost chat (2026-11-19, docs/GHOST_MODE.md) ──────────────────
// MODULE-LEVEL for the same reason as applyQueueControl: the speech handlers
// are bare route callbacks with no `this`.
/**
 * Is this speech request for a ghost conversation? The body may name the chat
 * the speech is for (`chatId`) — the posture is then read from THAT chat's row
 * after the same read-access check the neighbouring chat routes use (owner or
 * project member; anything else is the uniform 404, so a stranger's chat id
 * never reveals whether it exists, let alone whether it is ghost). The flag is
 * never taken from the client for a named chat. `ghost: true` without a chat
 * id (the home composer armed for a ghost chat that does not exist yet) may
 * only TIGHTEN the posture. Answers null after sending a 400/404 itself.
 */
async function speechGhostPosture(req: Request, res: Response): Promise<{ ghost: boolean } | null> {
  const body = (req.body && typeof req.body === 'object' ? req.body : {}) as { chatId?: unknown; ghost?: unknown };
  let ghost = body.ghost === true;
  const rawChatId = body.chatId;
  if (rawChatId === undefined || rawChatId === null || rawChatId === '') return { ghost };
  if (typeof rawChatId !== 'string') {
    res.status(400).json({ error: 'chatId must be a string' });
    return null;
  }
  const userId = req.user?.id;
  const { access, exists } = userId
    ? await digbyService.getChatAccess(rawChatId, userId).catch(() => ({ access: 'none' as const, exists: false }))
    : { access: 'none' as const, exists: false };
  if (!chatReadAccessGranted({ userId, access, exists })) {
    res.status(404).json({ error: 'Chat not found' }); // no existence (or posture) leak
    return null;
  }
  const row = await prisma.crossModelChat.findUnique({ where: { id: rawChatId }, select: { ghostMode: true } });
  if (isGhostChatRow(row)) ghost = true;
  return { ghost };
}

function ghostSpeechRefusalBody(err: { message: string; code: string }) {
  return { error: err.message, code: err.code };
}

export class CrossModelMediaHandlers {
  /**
   * POST /api/digby/ux/beacon — compute policy step 0 (2026-09-26).
   * The frontend's perceived-latency beacon: first paint of an answer, a
   * revision seen, a Dig-deeper / sign-in tap, an abandon. ONE loop_metrics
   * row (kind ux_beacon, value = client ms when sent); never a model call, never
   * a user-visible effect. UX_BEACON_DISABLED=1 ⇒ 204 with nothing recorded.
   * Anonymous-capable: the row carries only chat/message ids the client already
   * holds and a guest flag.
   */
  async uxBeacon(req: Request, res: Response, next: NextFunction) {
    try {
      if (uxBeaconDisabled()) { res.status(204).end(); return; }
      const userId = (req as any).user?.id ?? null;
      const { event, chatId, messageId, ms, mode, target, sessionId: bodySessionId, attempts, outcome, guest: bodyGuest } = req.body as { event: string; chatId?: string; messageId?: string; ms?: number; mode?: string; target?: string; sessionId?: string; attempts?: number; outcome?: string; guest?: boolean };
      // Guest rows key on `anon-<sid>` (audit 2026-09-26 guest-persistence-4) —
      // the SAME key ux_ttft / compute_policy stamp — so beacon rows join them.
      const guestSid = !chatId && !userId
        ? (typeof bodySessionId === 'string' && GUEST_SESSION_ID_RE.test(bodySessionId) ? bodySessionId : (typeof req.cookies?.[SESSION_COOKIE] === 'string' ? req.cookies[SESSION_COOKIE] : undefined))
        : undefined;
      const beaconSessionId = chatId ?? (guestSid ? `anon-${guestSid}` : undefined);
      // Stream drops (2026-10-20): the client's stream_drop / stream_resume
      // beacons carry { attempts, ms = since the send, outcome, guest } and ride
      // the stream-drop throttle (this endpoint is public — a flapping client
      // must not flood loop_metrics); SSE_DROP_TELEMETRY_DISABLED=1 ⇒ nothing.
      // Their own budget, capped per client (the hashed hops-anchored client
      // ip — never req.ip, the ALB node): a client rotating chat uuids can
      // neither silence the server's own drop rows nor everyone else's beacons.
      const streamEvent = STREAM_BEACON_EVENTS.has(event);
      if (streamEvent) {
        const client = hashedClientKey(req as any);
        if (!allowStreamBeacon(event, beaconSessionId ?? (client ? `ip:${client}` : undefined), client)) { res.status(204).end(); return; }
      }
      recordLoopMetric({
        kind: LOOP_METRIC_KINDS.UX_BEACON,
        sessionId: beaconSessionId,
        ...(typeof ms === 'number' ? { value: ms, unit: 'ms' } : {}),
        meta: {
          event, ...(messageId ? { messageId } : {}), ...(mode ? { mode } : {}), ...(target ? { target } : {}),
          guest: streamEvent && typeof bodyGuest === 'boolean' ? bodyGuest : !userId,
          ...(streamEvent && typeof attempts === 'number' ? { attempts } : {}),
          ...(streamEvent && outcome ? { outcome } : {}),
        },
      });
      res.status(204).end();
    } catch (error) {
      next(error);
    }
  }

  /**
   * POST /api/digby/transcribe
   * Transcribe audio on the Speech-to-text (ASR) seat (speech.ts: override →
   * self-hosted STT → DashScope qwen3-asr-flash). Optional `chatId` (the chat
   * the speech is for) / `ghost` — see speechGhostPosture: a ghost request runs
   * on a self-hosted first leg only, with no fallback, else 409
   * { error, code: 'GHOST_SPEECH_REFUSED' }.
   */
  async transcribeAudio(req: Request, res: Response, next: NextFunction) {
    try {
      const { audio, mimeType = 'audio/webm', filename = 'recording.webm', diarize } = req.body as {
        audio: string;
        mimeType?: string;
        filename?: string;
        /** CHAT-13: who said what — see speech.ts transcribeAudioDetailed. */
        diarize?: boolean;
      };
      if (!audio?.trim()) {
        return res.status(400).json({ error: 'audio is required (base64 encoded)' });
      }
      // Speaker hints are validated before any audio work (or ghost lookup).
      let hints: import('./speech').DiarizeHints | null = null;
      if (diarize === true) {
        const { parseDiarizeHints } = await import('./speech');
        const parsed = parseDiarizeHints(req.body as Record<string, unknown>);
        if ('error' in parsed) return res.status(400).json({ error: parsed.error });
        hints = parsed.hints;
      }
      const posture = await speechGhostPosture(req, res);
      if (!posture) return;
      const buffer = Buffer.from(audio, 'base64');
      const ghostOpts = posture.ghost ? { ghost: true } : undefined;
      if (hints) {
        // Diarized: the same chain and ghost rules; speakers only from a
        // self-hosted seat that supports it, else speakers: null + the reason.
        const { transcribeAudioDetailed } = await import('./speech');
        const result = await transcribeAudioDetailed(buffer, filename, mimeType, { ...ghostOpts, diarize: hints });
        logger.info(`transcribeAudio: ${result.text.length} chars transcribed, diarized: ${result.speakers ? `${result.speakers.length} speaker(s)` : `no (${result.speakersReason})`}`);
        return res.json({ success: true, ...result });
      }
      const { transcribeAudio } = await import('./speech');
      const text = await transcribeAudio(buffer, filename, mimeType, ghostOpts);
      logger.info(`transcribeAudio: ${text.length} chars transcribed`);
      res.json({ success: true, text });
    } catch (error: any) {
      if (error?.code === 'GHOST_SPEECH_REFUSED') return res.status(409).json(ghostSpeechRefusalBody(error));
      logger.error('Transcription error:', error.response?.data || error.message);
      res.status(500).json({ error: 'Transcription failed', details: error.response?.data?.error?.message || error.message });
    }
  }

  /**
   * GET /api/digby/speech/ghost-status
   * Whether the mic and Read aloud can work in a ghost chat on this instance:
   * { asrSelfHosted, ttsSelfHosted } — true when that seat's first leg is a
   * self-hosted endpoint (speech.ts ghostSpeechPosture), the same decision
   * POST /transcribe and /tts(/stream) enforce. Booleans only — never a host,
   * model or key. The client reads it only while a ghost chat is open.
   */
  async ghostSpeechStatus(_req: Request, res: Response, next: NextFunction) {
    try {
      const { ghostSpeechPosture } = await import('./speech');
      const [asr, tts] = await Promise.all([ghostSpeechPosture('asr'), ghostSpeechPosture('tts')]);
      res.json({ success: true, data: { asrSelfHosted: asr.selfHosted, ttsSelfHosted: tts.selfHosted } });
    } catch (error) {
      next(error);
    }
  }

  /**
   * GET /api/digby/speech/status (ticket d6660cd9)
   * Read-aloud state for THIS user's browser: { ttsAvailable, ttsSelfHosted,
   * client, likelyProblem }. ttsAvailable = the instance's Text-to-speech seat
   * has a leg right now; client = the browser's last capability report (null
   * until one was sent); likelyProblem names the most probable silent cause.
   * Booleans + the user's own browser facts only — never a seat, model or key.
   */
  async voiceStatus(req: Request, res: Response, next: NextFunction) {
    try {
      const { ttsAvailability } = await import('./speech');
      const { readVoiceClientCapability } = await import('./speech-client-status');
      const { voiceClientProblem } = await import('./voice-client-capability');
      const userId = req.user?.id;
      const [tts, client] = await Promise.all([
        ttsAvailability(),
        userId ? readVoiceClientCapability(userId) : Promise.resolve(null),
      ]);
      res.json({
        success: true,
        data: {
          ttsAvailable: tts.available,
          ttsSelfHosted: tts.selfHosted,
          client: client ?? null,
          likelyProblem: tts.available
            ? voiceClientProblem(client)
            : 'Read-aloud is unavailable on this instance: no text-to-speech model is configured.',
        },
      });
    } catch (error) {
      next(error);
    }
  }

  /**
   * POST /api/digby/speech/client-status (ticket d6660cd9)
   * The chat UI reports what THIS browser can do for speech (speechSynthesis,
   * voice counts, whether a user gesture has happened, the AudioContext
   * state). Stored per user (speech-client-status.ts, Redis, 30-day TTL) so
   * get_instance_setup / get_account_overview can answer "why can't you read
   * out loud" factually. Body: { speechSynthesis, voiceCount, localVoiceCount,
   * englishVoiceCount, userActivation, audioContextState } — all optional,
   * bounded server-side.
   */
  async reportVoiceClientStatus(req: Request, res: Response, next: NextFunction) {
    try {
      const userId = req.user?.id;
      if (!userId) return res.status(401).json({ error: 'Authentication required' });
      const { reportVoiceClientCapability } = await import('./speech-client-status');
      const record = await reportVoiceClientCapability(userId, req.body);
      res.json({ success: true, data: { report: record } });
    } catch (error) {
      next(error);
    }
  }

  /**
   * GET /api/digby/speech/capabilities  (CHAT-13)
   * What the Speech-to-text seat can do beyond plain text right now:
   * { diarization, reason, maxSpeakers } — diarization is true when the seat's
   * first leg is self-hosted and its STT server advertises speaker
   * diarization (speech.ts speechCapabilities). Booleans/codes only — never a
   * host, model or key.
   */
  async speechCapabilities(_req: Request, res: Response, next: NextFunction) {
    try {
      const [{ speechCapabilities }, { isVoiceRealtimeWsAttached }] = await Promise.all([
        import('./speech'),
        import('./voice-realtime-ws'),
      ]);
      const caps = await speechCapabilities();
      res.json({ success: true, data: isVoiceRealtimeWsAttached() ? { ...caps, realtimeVoice: true } : caps });
    } catch (error) {
      next(error);
    }
  }

  /**
   * POST /api/digby/tts
   * Text-to-speech on the Text-to-speech seat (speech.ts: override →
   * DashScope qwen3-tts-flash). Returns base64 audio + its MIME type (the
   * client plays whatever type comes back).
   */
  async textToSpeech(req: Request, res: Response, next: NextFunction) {
    try {
      const { text, voice } = req.body as { text: string; voice?: string };
      if (!text?.trim()) {
        return res.status(400).json({ error: 'text is required' });
      }
      const posture = await speechGhostPosture(req, res);
      if (!posture) return;
      const { textToSpeech } = await import('./speech');
      const spoken = await textToSpeech(text, voice, posture.ghost ? { ghost: true } : undefined);
      const base64Audio = spoken.audio.toString('base64');
      logger.info(`textToSpeech: ${text.length} chars -> ${base64Audio.length} base64 bytes (${spoken.model}, voice ${spoken.voice}, ${spoken.mimeType})`);
      res.json({ success: true, audio: base64Audio, mimeType: spoken.mimeType, model: spoken.model, voice: spoken.voice });
    } catch (error: any) {
      if (error?.code === 'GHOST_SPEECH_REFUSED') return res.status(409).json(ghostSpeechRefusalBody(error));
      logger.error('TTS error:', error.response?.data || error.message);
      res.status(500).json({ error: 'Text-to-speech failed', details: error.message });
    }
  }

  /**
   * POST /api/digby/tts/stream  (ticket 2774d2b7)
   *
   * Progressive twin of POST /tts for read-aloud: the answer's ≤600-char
   * sentence chunks synthesize with bounded concurrency and each one is
   * flushed as its own NDJSON line the moment it is ready, so audio starts
   * playing after the FIRST chunk (~5-15 s) instead of after the whole answer
   * — the legacy single-JSON response spent ~14 s per chunk sequentially
   * (50-130 s for a multi-paragraph answer), which outlived both the web
   * client's 45 s axios timeout and nginx's 60 s idle ceiling: the speaker
   * button "just spins and dies" with no audio and no backend error.
   *
   * Wire shape — one JSON object per \n-terminated line:
   *   {"type":"chunk","index":<text order>,"total":<chunks>,"mimeType":"audio/wav","audio":"<base64>"}
   *   {"type":"done","delivered":<n>,"model":"qwen3-tts-flash","voice":"Cherry"}
   *   {"type":"error","message":"…","partial":true?}   (after chunks = partial audio)
   *   {"type":"ping"}                                   (20 s keepalive — resets
   *                                                      nginx's idle timer, the
   *                                                      same doctrine as the SSE
   *                                                      heartbeat comments)
   * The tts seat override (a /audio/speech mp3 model) yields exactly one chunk
   * line — the client plays it alone, no WAV join. Chunks may arrive out of
   * completion order; the client concatenates/plays by `index`.
   */
  async textToSpeechStream(req: Request, res: Response, next: NextFunction) {
    const { text, voice } = (req.body || {}) as { text?: string; voice?: string };
    if (!text?.trim()) {
      return res.status(400).json({ error: 'text is required' });
    }
    // Ghost chat (2026-11-19): decided BEFORE the NDJSON headers commit, so a
    // refusal is a real 409 the client can read, not an in-stream error line.
    let ghost = false;
    try {
      const posture = await speechGhostPosture(req, res);
      if (!posture) return;
      ghost = posture.ghost;
      if (ghost) {
        const { ghostSpeechPosture, GhostSpeechRefusedError } = await import('./speech');
        if (!(await ghostSpeechPosture('tts')).selfHosted) {
          return res.status(409).json(ghostSpeechRefusalBody(new GhostSpeechRefusedError('tts')));
        }
      }
    } catch (error: any) {
      logger.error('TTS stream ghost check error:', error?.message || error);
      return res.status(500).json({ error: 'Text-to-speech failed', details: error?.message });
    }
    res.status(200);
    res.setHeader('Content-Type', 'application/x-ndjson; charset=utf-8');
    res.setHeader('Cache-Control', 'no-store');
    res.setHeader('X-Accel-Buffering', 'no'); // nginx must forward each line now, not buffer the stream
    res.flushHeaders();
    let wrote = false;
    const write = (line: Record<string, unknown>) => {
      if (res.writableEnded) return false;
      res.write(`${JSON.stringify(line)}\n`);
      wrote = true;
      return true;
    };
    // Keepalive while the vendor synthesizes (a slow first chunk must not hit
    // nginx's 60 s idle ceiling — memory-bank SSE doctrine, NDJSON flavour).
    const keepalive = setInterval(() => { write({ type: 'ping' }); }, 20_000);
    // The listener gone (stop button, navigation): stop paying the vendor for
    // chunks nobody will hear.
    let clientGone = false;
    res.on('close', () => { clientGone = true; });
    try {
      const { synthesizeSpeechProgressively } = await import('./speech');
      const result = await synthesizeSpeechProgressively(
        text,
        voice,
        // ghost: the first leg only, self-hosted only, no fallback (speech.ts re-checks on its own resolution).
        { dashscopeKey: externalProviderEnvKey('DASHSCOPE_API_KEY') || '', ...(ghost ? { ghost: true } : {}) },
        (part, total) => {
          if (clientGone) return;
          write({ type: 'chunk', index: part.index, total, mimeType: part.mimeType, audio: part.audio.toString('base64') });
        },
      );
      if (!clientGone) {
        write({ type: 'done', delivered: result.delivered, model: result.model, voice: result.voice, mimeType: result.mimeType });
        logger.info(`tts/stream: ${text.length} chars -> ${result.delivered} chunk(s) on ${result.model} (${result.mimeType})`);
      }
    } catch (error: any) {
      const partial = !!(error as Error & { partial?: boolean })?.partial;
      logger.error('TTS stream error:', error.response?.data || error.message);
      if (!wrote && !clientGone) {
        // Nothing was delivered — answer as a normal JSON error so the client
        // can show its toast (headers are already sent as NDJSON; the body line
        // carries the same shape).
        write({ type: 'error', message: error.message || 'Text-to-speech failed' });
      } else if (!clientGone) {
        write({ type: 'error', message: error.message || 'Text-to-speech failed', partial });
      }
    } finally {
      clearInterval(keepalive);
      if (!res.writableEnded) res.end();
    }
  }

  /**
   * POST /api/digby/images/generate
   * Image generation on the Image generator seat (image-generate.ts) — the
   * REST mirror of the generate_image tool (owner 2026-09-24): identical
   * validation, reference resolution, rate slots (8/hour/chat, 40/day/user)
   * and storage — the bytes land in generated_files and are served by
   * GET /generated-files/:id/inline (+ /download). Authed + rejectChild.
   * Body: { prompt, aspect?, style?, polish?, negativePrompt?, referenceUploadId?, referenceFileId?, chatId? }
   * 200 { success, fileId, filename, mimeType, width?, height?, size, model, provider, referenceMode, editLegSource?, latencyMs, inlineUrl, downloadUrl }
   * 400 bad input · 401 · 403 child · 404 reference not found · 413 { error:'quota' }
   * 422 { error:'refused' } · 429 { error:'rate_limited', scope } · 502 provider · 503 { error:'unconfigured' }
   * 503 { error:'owner_unresolved' } — the caller's account could not be resolved
   * (stale/deleted user row), so nothing was persisted; ticket e4d345a9.
   */
  async generateImage(req: Request, res: Response) {
    const t0 = Date.now();
    try {
      const userId = req.user!.id;
      const body = (req.body && typeof req.body === 'object' ? req.body : {}) as Record<string, any>;
      // n is never model-exposed and never accepted here: a second image is a
      // second call, which the caps meter.
      if (body.n !== undefined && body.n !== null && Number(body.n) !== 1) {
        return res.status(400).json({ error: 'n must be 1 — request a second image with a second call.' });
      }
      const te = await import('./tool-executor');
      const parsed = te.validateGenerateImageArgs(body);
      if (!parsed.ok) return res.status(400).json({ error: parsed.message });
      const { prompt, aspect, style, polish, negativePrompt } = parsed.input;

      // Chat attribution follows the tool's rule: only one of the caller's own
      // chats may be named (the Files sidebar filters by chatId).
      let chatId: string | null = null;
      if (body.chatId !== undefined && body.chatId !== null && body.chatId !== '') {
        if (typeof body.chatId !== 'string') return res.status(400).json({ error: 'chatId must be a string' });
        chatId = await new te.ToolCache(userId, null).generatedFileChatId(body.chatId);
        if (!chatId) return res.status(400).json({ error: 'chatId must be one of your own chats' });
      }

      // Owner ask 2026-11-18: `referenceUploadIds` (plural) anchors ONE render
      // on SEVERAL photos — same resolution, same per-id errors, native edit
      // route carries every one as `image[]`. Wins over the singular fields.
      let multiRefs: import('./tool-executor').ImageReference[] | undefined;
      if (Array.isArray(body.referenceUploadIds) && body.referenceUploadIds.length) {
        const multi = await te.resolveImageReferences(userId, { referenceUploadIds: body.referenceUploadIds });
        if (!multi.ok) return res.status(multi.status).json({ error: multi.message });
        multiRefs = multi.references;
      }

      const ref = await te.resolveImageReference(userId, { referenceFileId: body.referenceFileId, referenceUploadId: body.referenceUploadId });
      if (!ref.ok) return res.status(ref.status).json({ error: ref.message });

      // Storage quota pre-flight BEFORE the slots and the paid provider call
      // (review 2026-09-24) — the tool's order exactly; 413 like the post-call
      // byte-accurate refusal in storeGeneratedImage.
      const quotaPre = await te.preflightImageQuota(userId);
      if (quotaPre) return res.status(413).json({ error: 'quota', message: quotaPre });

      // Caps BEFORE the provider call; refunded on any failure below.
      const slots = await te.takeImageGenerationSlots(userId, chatId ?? `rest-${userId}`);
      if (!slots.ok) {
        void te.recordImageGenerationMetric(chatId, 0, { surface: 'rest', ok: false, rateLimited: true, scope: slots.scope, cap: slots.cap, chatId: chatId ?? undefined });
        return res.status(429).json({ error: 'rate_limited', scope: slots.scope, cap: slots.cap, message: slots.message });
      }

      let img: import('./image-generate').GeneratedImage;
      try {
        const { generateImage } = await import('./image-generate');
        img = await generateImage({ prompt, aspect, style, polish, negativePrompt, reference: ref.reference, ...(multiRefs ? { references: multiRefs } : {}) });
      } catch (error: any) {
        await slots.refund();
        const code = typeof error?.code === 'string' ? error.code : 'provider';
        // Scrubbed message only — never the request body, never error.config
        // (axios echoes Authorization + base64 bodies there).
        const details = te.scrubImageSecrets(String(error?.message || 'unknown error')).slice(0, 300);
        logger.error(`generateImage (${code}) failed after ${Date.now() - t0}ms user=${userId}: ${details}`);
        void te.recordImageGenerationMetric(chatId, Date.now() - t0, { surface: 'rest', ok: false, code, chatId: chatId ?? undefined });
        if (code === 'refused') return res.status(422).json({ error: 'refused', message: details });
        if (code === 'unconfigured') return res.status(503).json({ error: 'unconfigured', message: details });
        return res.status(502).json({ error: 'Image generation failed', details, code });
      }

      let stored: { id: string; filename: string };
      try {
        stored = await te.storeGeneratedImage(userId, chatId, img, { prompt, aspect, style });
      } catch (error: any) {
        await slots.refund();
        if (error?.code === 'quota') return res.status(413).json({ error: 'quota', message: String(error.message) });
        // Ticket e4d345a9: same typed containment as the tool seam — an
        // unresolvable owner is a 503 with one honest sentence, never a 500
        // carrying the raw prisma FK text.
        if (error?.code === 'owner_unresolved') return res.status(503).json({ error: 'owner_unresolved', message: String(error.message) });
        throw error;
      }

      const mimeType = te.sniffGeneratedImageMime(img.bytes) ?? img.mimeType;
      void te.recordImageGenerationMetric(chatId, img.latencyMs, {
        surface: 'rest', ok: true, model: img.model, provider: img.provider, spec: img.spec, aspect: aspect ?? 'square',
        referenceMode: img.referenceMode, editLegSource: img.editLegSource, bytes: img.bytes.length, chatId: chatId ?? undefined,
        // 09a03aef: the observable substitution signal — keys present ONLY on
        // a substituted serve (servingSpec != seat spec).
        ...(img.substitutedFor ? { substitutedFor: img.substitutedFor, substitutionReason: img.substitutionReason } : {}),
      });
      logger.info(`generateImage: ${stored.filename} (${mimeType}, ${img.bytes.length} bytes; ${img.model} via ${img.provider}, ${img.latencyMs}ms${img.substitutedFor ? `, SUBSTITUTED for ${img.substitutedFor} (${img.substitutionReason})` : ''}) user=${userId}`);
      res.json({
        success: true,
        fileId: stored.id,
        filename: stored.filename,
        mimeType,
        width: img.width,
        height: img.height,
        size: img.bytes.length,
        model: img.model,
        provider: img.provider,
        referenceMode: img.referenceMode,
        editLegSource: img.editLegSource,
        referenceCount: img.referenceCount,
        // 09a03aef: API consumers see the same substitution flag the tool path does.
        substitutedFor: img.substitutedFor,
        substitutionReason: img.substitutionReason,
        latencyMs: img.latencyMs,
        inlineUrl: te.inlineGeneratedPath(stored.id),
        downloadUrl: `/api/digby/generated-files/${stored.id}/download`,
      });
    } catch (error: any) {
      logger.error(`generateImage error: ${error?.message || error}`);
      res.status(500).json({ error: 'Image generation failed' });
    }
  }

  /**
   * POST /api/digby/videos/generate
   * Video generation on the Video generator seat (video-generate.ts) — the REST
   * mirror of the generate_video tool (owner 2026-11-16): identical
   * validation, reference resolution, rate slots (3/hour/chat, 12/day/user)
   * and storage — the clip lands in generated_files and is served by
   * GET /generated-files/:id/inline (+ /download). Authed + rejectChild.
   * A render takes 1–5 minutes: the response is held open for it, inside the
   * seat's own 10-minute budget.
   * Body: { prompt, aspect?, duration?, referenceUploadId?, referenceFileId?, chatId? }
   * 200 { success, fileId, filename, mimeType, width?, height?, durationSec?, size, model, provider, referenceMode, substitutedFor?, substitutionReason?, latencyMs, inlineUrl, downloadUrl }
   * 400 bad input · 401 · 403 child · 404 reference not found · 413 { error:'quota' }
   * 422 { error:'refused' } · 429 { error:'rate_limited', scope } · 502 provider · 503 { error:'unconfigured' }
   * 503 { error:'owner_unresolved' } — the caller's account could not be resolved
   * (stale/deleted user row), so nothing was persisted.
   */
  async generateVideo(req: Request, res: Response) {
    const t0 = Date.now();
    try {
      const userId = req.user!.id;
      const body = (req.body && typeof req.body === 'object' ? req.body : {}) as Record<string, any>;
      if (body.n !== undefined && body.n !== null && Number(body.n) !== 1) {
        return res.status(400).json({ error: 'n must be 1 — request a second clip with a second call.' });
      }
      const te = await import('./tool-executor');
      const parsed = te.validateGenerateVideoArgs(body);
      if (!parsed.ok) return res.status(400).json({ error: parsed.message });
      const { prompt, aspect, duration } = parsed.input;

      let chatId: string | null = null;
      if (body.chatId !== undefined && body.chatId !== null && body.chatId !== '') {
        if (typeof body.chatId !== 'string') return res.status(400).json({ error: 'chatId must be a string' });
        chatId = await new te.ToolCache(userId, null).generatedFileChatId(body.chatId);
        if (!chatId) return res.status(400).json({ error: 'chatId must be one of your own chats' });
      }

      const ref = await te.resolveImageReference(userId, { referenceFileId: body.referenceFileId, referenceUploadId: body.referenceUploadId });
      if (!ref.ok) return res.status(ref.status).json({ error: ref.message });

      const quotaPre = await te.preflightVideoQuota(userId);
      if (quotaPre) return res.status(413).json({ error: 'quota', message: quotaPre });

      const slots = await te.takeVideoGenerationSlots(userId, chatId ?? `rest-${userId}`);
      if (!slots.ok) {
        void te.recordVideoGenerationMetric(chatId, 0, { surface: 'rest', ok: false, rateLimited: true, scope: slots.scope, cap: slots.cap, chatId: chatId ?? undefined });
        return res.status(429).json({ error: 'rate_limited', scope: slots.scope, cap: slots.cap, message: slots.message });
      }

      let video: import('./video-generate').GeneratedVideo;
      try {
        const { generateVideo } = await import('./video-generate');
        video = await generateVideo({ prompt, aspect, duration, reference: ref.reference });
      } catch (error: any) {
        await slots.refund();
        const code = typeof error?.code === 'string' ? error.code : 'provider';
        const details = te.scrubImageSecrets(String(error?.message || 'unknown error')).slice(0, 300);
        logger.error(`generateVideo (${code}) failed after ${Date.now() - t0}ms user=${userId}: ${details}`);
        void te.recordVideoGenerationMetric(chatId, Date.now() - t0, { surface: 'rest', ok: false, code, chatId: chatId ?? undefined });
        if (code === 'refused') return res.status(422).json({ error: 'refused', message: details });
        if (code === 'unconfigured') return res.status(503).json({ error: 'unconfigured', message: details });
        if (code === 'no-animate-leg') return res.status(400).json({ error: 'no_animate_leg', message: details });
        return res.status(502).json({ error: 'Video generation failed', details, code });
      }

      let stored: { id: string; filename: string };
      try {
        stored = await te.storeGeneratedVideo(userId, chatId, video, { prompt, aspect });
      } catch (error: any) {
        await slots.refund();
        if (error?.code === 'quota') return res.status(413).json({ error: 'quota', message: String(error.message) });
        if (error?.code === 'owner_unresolved') return res.status(503).json({ error: 'owner_unresolved', message: String(error.message) });
        throw error;
      }

      const mimeType = te.sniffGeneratedVideoMime(video.bytes) ?? video.mimeType;
      void te.recordVideoGenerationMetric(chatId, video.latencyMs, {
        surface: 'rest', ok: true, model: video.model, provider: video.provider, spec: video.spec, aspect: aspect ?? 'landscape',
        durationSec: video.durationSec, referenceMode: video.referenceMode, bytes: video.bytes.length, chatId: chatId ?? undefined,
        ...(video.substitutedFor ? { substitutedFor: video.substitutedFor, substitutionReason: video.substitutionReason } : {}),
      });
      logger.info(`generateVideo: ${stored.filename} (${mimeType}, ${video.bytes.length} bytes; ${video.model} via ${video.provider}, ${video.latencyMs}ms${video.substitutedFor ? `, SUBSTITUTED for ${video.substitutedFor} (${video.substitutionReason})` : ''}) user=${userId}`);
      res.json({
        success: true,
        fileId: stored.id,
        filename: stored.filename,
        mimeType,
        width: video.width,
        height: video.height,
        durationSec: video.durationSec,
        size: video.bytes.length,
        model: video.model,
        provider: video.provider,
        referenceMode: video.referenceMode,
        substitutedFor: video.substitutedFor,
        substitutionReason: video.substitutionReason,
        latencyMs: video.latencyMs,
        inlineUrl: te.inlineGeneratedPath(stored.id),
        downloadUrl: `/api/digby/generated-files/${stored.id}/download`,
      });
    } catch (error: any) {
      logger.error(`generateVideo error: ${error?.message || error}`);
      res.status(500).json({ error: 'Video generation failed' });
    }
  }
}

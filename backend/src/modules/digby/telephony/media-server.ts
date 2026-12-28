/**
 * SUP-7 telephony — the MEDIA WEBSOCKET a provider streams a live call over.
 *
 *   /api/digby/telephony/media/twilio   Twilio Media Streams
 *   /api/digby/telephony/media/telnyx   Telnyx media streaming
 *
 * Attached to the backend's HTTP server (server.ts) as an `upgrade` handler —
 * behind the self-host Caddy entrypoint this path rides `reverse_proxy /api/*`,
 * which proxies WebSocket upgrades as is.
 *
 * AUTH: the socket is public by URL, so nothing is bridged until the
 * provider's first `start` message carries a valid call token (minted by the
 * signature-verified voice webhook, call-token.ts) for a live-agent call that
 * has not been bridged yet (claimed once in Redis). No token within
 * HARD_TIMEOUT_MS.mediaStart, a bad token, or a second connection for the
 * same call → the socket closes. Telephony off or air-gapped → the upgrade
 * is refused (503 / 404). At most TELEPHONY_LIMITS.maxMediaSessions per
 * process.
 *
 * The bridge itself is thin: provider frames → voice-session.ts; the
 * session's audio / clear / mark → the provider's framing (adapter.media).
 */

import type { IncomingMessage, Server } from 'http';
import type { Duplex } from 'stream';
import logger from '../../../utils/logger';
import { callTokenSecret, verifyCallToken } from './call-token';
import { appendTranscriptLine, finishCall, loadSessionContext, raiseOwnerRequest } from './voice-calls';
import { ownerThreadChat } from './phone-threads';
import { TELEPHONY_MEDIA_PREFIX, telephonyProvider, telephonyUrls } from './providers';
import type { MediaCodec, TelephonyProviderAdapter } from './providers/types';
import { claimReplay } from './signatures';
import { telephonyConfig } from './telephony-config';
import { loadOwnerVoiceToolsSetting } from './telephony.service';
import { HARD_TIMEOUT_MS, LATENCY_BUDGET_MS, TELEPHONY_LIMITS } from './telephony-limits';
import { ops } from './telephony-ops';
import { wavToMulaw8k } from './mulaw';
import { SPOKEN, providerLanguage, voiceTurn } from './voice-agent';
import { VoiceSession, sessionLimits } from './voice-session';
import { runOwnerVoiceTurn } from './voice-tools';

const ESCAPED_MEDIA_PREFIX = TELEPHONY_MEDIA_PREFIX.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
export const MEDIA_PATH_RE = new RegExp(`^${ESCAPED_MEDIA_PREFIX}/(twilio|telnyx)/?(?:\\?.*)?$`, 'i');

let live = 0;

/** A WebSocket-like object (ws's WebSocket; tests pass a fake). */
export interface MediaSocket {
  send(data: string): void;
  close(code?: number, reason?: string): void;
  on(event: 'message', fn: (data: Buffer | string) => void): void;
  on(event: 'close', fn: () => void): void;
  on(event: 'error', fn: (err: Error) => void): void;
}

/**
 * Bridge one provider media socket to a voice session. Exported for tests (a
 * fake socket, a fake adapter). Resolves when the socket closes.
 */
export function bridgeMediaSocket(ws: MediaSocket, provider: TelephonyProviderAdapter, opts: { queryToken?: string | null } = {}): void {
  const codec: MediaCodec = provider.media;
  let session: VoiceSession | null = null;
  let streamId = '';
  let providerCallId = '';
  let callId: string | null = null;
  let closed = false;
  live += 1;
  const startTimer = setTimeout(() => { if (!session) ws.close(1008, 'no start'); }, HARD_TIMEOUT_MS.mediaStart);

  const close = async () => {
    if (closed) return;
    closed = true;
    live = Math.max(0, live - 1);
    clearTimeout(startTimer);
    if (session) await session.onHangup();
  };
  ws.on('close', () => { void close(); });
  ws.on('error', () => { void close(); });

  ws.on('message', (data) => {
    const msg = codec.parse(typeof data === 'string' ? data : data.toString('utf8'));
    if (!msg) return;
    if (msg.kind === 'start') {
      if (session || callId) return;
      void (async () => {
        const cfg = telephonyConfig();
        const id = verifyCallToken(callTokenSecret(cfg), msg.callToken ?? opts.queryToken ?? null);
        if (!id || !(await claimReplay('media', id))) return ws.close(1008, 'bad token');
        const ctx = await loadSessionContext(id).catch(() => null);
        if (!ctx) return ws.close(1008, 'not a live call');
        callId = id;
        streamId = msg.streamId;
        providerCallId = msg.providerCallId;
        const limits = sessionLimits(ctx.direction, ctx.remainingMinutes);
        const say = SPOKEN[ctx.language];
        const t0 = Date.now();
        const adminToolsMode = ctx.turn.callerKind === 'owner'
          ? await loadOwnerVoiceToolsSetting().catch(() => 'off' as const)
          : 'off';
        const ownerToolsOn =
          ctx.turn.callerKind === 'owner' &&
          adminToolsMode === 'calendar_notes' &&
          ctx.line.settings.allowConnectors === true;
        const followUpCounter = { count: 0 };
        await (await import('../../../config/database')).default.telephonyCall.updateMany({ where: { id, answeredAt: null }, data: { answeredAt: new Date(), status: 'in_progress' } }).catch(() => undefined);
        session = new VoiceSession({
          sendAudio: (audio) => { if (!closed) ws.send(codec.audio(streamId, audio)); },
          clearAudio: () => { if (!closed) ws.send(codec.clear(streamId)); },
          sendMark: (name) => { if (!closed) ws.send(codec.mark(streamId, name)); },
          hangup: async () => { await provider.hangup(providerCallId).catch(() => undefined); ws.close(1000, 'done'); },
          fallbackToVoicemail: async () => {
            const db = (await import('../../../config/database')).default as any;
            await db.telephonyCall.update({ where: { id }, data: { mode: 'voicemail' } }).catch(() => undefined);
            const agent = ctx.line.agent?.name ?? 'Digby';
            await provider.redirectToVoicemail(providerCallId, {
              mode: 'voicemail', sayText: say.voicemail(agent), language: providerLanguage(ctx.language), callRowId: id,
              recordingStatusUrl: provider.id === 'twilio' ? telephonyUrls(cfg.publicBaseUrl)?.twilioRecording ?? '' : telephonyUrls(cfg.publicBaseUrl)?.telnyx ?? '',
              maxSeconds: TELEPHONY_LIMITS.voicemailMaxSeconds,
            }).catch(() => undefined);
            ws.close(1000, 'voicemail');
          },
          stt: (wav) => ops().transcribe(wav, 'caller.wav'),
          tts: async (text) => {
            const r = await ops().synthesize(text);
            return wavToMulaw8k(r.audio);
          },
          turn: (transcript) => ownerToolsOn
            ? runOwnerVoiceTurn(
                { ...ctx.turn, ownerReadToolsEnabled: true },
                transcript,
                ops().model,
                {
                  ownerId: ctx.ownerId,
                  ownerToolsOptedIn: true,
                  resolveChatId: () => ownerThreadChat(ctx.line),
                  remoteE164: ctx.remoteE164,
                  agentName: ctx.turn.agentName,
                  followUpCounter,
                  maxFollowUpsPerCall: 3,
                },
              )
            : voiceTurn(ctx.turn, transcript, ops().model),
          onTranscript: (entry) => appendTranscriptLine(id, entry.speaker, entry.text),
          onOwnerRequest: (summary) => raiseOwnerRequest(ctx, summary),
          onEnd: async (r) => {
            if (r.reason !== 'voicemail_fallback') await finishCall(id, { reason: r.reason, turns: r.turns });
            else {
              const db = (await import('../../../config/database')).default as any;
              await db.telephonyCall.update({ where: { id }, data: { turns: r.turns, endReason: r.reason } }).catch(() => undefined);
            }
          },
          now: () => Date.now(),
          setTimer: (fn, ms) => setTimeout(fn, ms),
          clearTimer: (h) => clearTimeout(h as NodeJS.Timeout),
          log: (event, fields) => {
            const parts = Object.entries(fields).map(([k, v]) => `${k}=${v}`).join(' ');
            const line = `telephony: call ${id.slice(0, 8)} ${event} ${parts}`;
            if (event === 'turn_latency' && fields.overBudget === true) logger.warn(line);
            else logger.info(line);
          },
        }, {
          disclosure: ctx.disclosure,
          greeting: ctx.greeting,
          openingText: ctx.openingText,
          goodbye: say.goodbye,
          maxLengthLine: say.maxLength,
          maxTurns: limits.maxTurns,
          maxCallMs: limits.maxCallMs,
          ...(ownerToolsOn ? {
            turnTimeoutMs: HARD_TIMEOUT_MS.toolTurn,
            modelBudgetMs: LATENCY_BUDGET_MS.toolTurnModel,
            totalBudgetMs: LATENCY_BUDGET_MS.toolTurnTotal,
          } : {}),
        });
        clearTimeout(startTimer);
        logger.info(`telephony: media session for call ${id.slice(0, 8)} (${ctx.callerLabel}) started in ${Date.now() - t0} ms`);
        await session.start();
      })().catch((err) => {
        logger.warn(`telephony: media session failed to start: ${err?.name ?? 'error'}`);
        ws.close(1011, 'error');
      });
      return;
    }
    if (!session) return;
    if (msg.kind === 'media' && (msg.track === 'inbound' || msg.track === 'inbound_track')) session.onMedia(msg.payload);
    else if (msg.kind === 'mark') session.onMark(msg.name);
    else if (msg.kind === 'stop') void close();
  });
}

/** Attach the media upgrade handler to the backend's HTTP server. Safe to call once per server. */
export function attachTelephonyMediaServer(server: Server): void {
  let wss: any = null;
  server.on('upgrade', (req: IncomingMessage, socket: Duplex, head: Buffer) => {
    const m = MEDIA_PATH_RE.exec(String(req.url ?? ''));
    if (!m) {
      // Not ours. When nothing else handles upgrades on this server, end the socket (Node would have).
      if (server.listenerCount('upgrade') <= 1) socket.destroy();
      return;
    }
    const cfg = telephonyConfig();
    const refuse = (status: number, text: string) => {
      socket.write(`HTTP/1.1 ${status} ${text}\r\nConnection: close\r\nContent-Length: 0\r\n\r\n`);
      socket.destroy();
    };
    if (cfg.state === 'airgap') return refuse(404, 'Not Found');
    const provider = telephonyProvider(cfg);
    if (!cfg.enabled || !provider || !cfg.voiceReady) return refuse(503, 'Service Unavailable');
    if (provider.id !== m[1].toLowerCase()) return refuse(404, 'Not Found');
    if (live >= TELEPHONY_LIMITS.maxMediaSessions) return refuse(503, 'Service Unavailable');
    void (async () => {
      if (!wss) {
        const { WebSocketServer } = await import('ws');
        wss = new WebSocketServer({ noServer: true, maxPayload: 256 * 1024 });
      }
      const queryToken = (() => {
        try { return new URL(String(req.url), 'http://local').searchParams.get('token'); } catch { return null; }
      })();
      wss.handleUpgrade(req, socket, head, (ws: any) => bridgeMediaSocket(ws, provider, { queryToken }));
    })().catch(() => socket.destroy());
  });
}

/** Tests only. */
export function __liveMediaSessions(): number {
  return live;
}

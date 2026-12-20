/**
 * SUP-7 telephony — the TELNYX adapter (Messaging API v2, Call Control API v2
 * with bidirectional media streaming). Verified against Telnyx's docs:
 *
 *   signature   https://developers.telnyx.com/docs/messaging/messages/receiving-webhooks —
 *               telnyx-signature-ed25519 (base64) over `{timestamp}|{raw body}`,
 *               telnyx-timestamp; reject timestamps over 5 minutes old
 *   messages    POST https://api.telnyx.com/v2/messages {from, to, text,
 *               messaging_profile_id?}; inbound `message.received` with
 *               data.payload.{id, from.phone_number, to[].phone_number, text}
 *   calls       Call Control: `call.initiated` (direction incoming) →
 *               POST /v2/calls/{call_control_id}/actions/answer with stream_url,
 *               stream_track, stream_bidirectional_mode 'rtp',
 *               stream_bidirectional_codec 'PCMU'; dial POST /v2/calls
 *               {connection_id, to, from, stream_url, …, client_state (base64),
 *               timeout_secs}; actions/speak {payload, voice, language};
 *               actions/record_start {format, channels, play_beep, max_length};
 *               actions/hangup; `call.recording.saved` (recording_urls);
 *               `call.hangup`
 *   media       https://developers.telnyx.com/docs/voice/programmable-voice/media-streaming —
 *               connected / start (stream_id, start.call_control_id,
 *               start.client_state, media_format PCMU 8000) / media / mark /
 *               dtmf / stop / error in; {event:'media', media:{payload}} (RTP
 *               payload base64, 20 ms – 30 s per message), {event:'clear'},
 *               {event:'mark', mark:{name}} out
 *   opt-out     Telnyx answers STOP itself at the messaging-profile level; when
 *               the inbound webhook carries autoresponse_type, Digby does not
 *               reply a second time.
 *
 * REST auth: `Authorization: Bearer <TELNYX_API_KEY>`.
 */

import { telephonyHttp } from './http';
import { verifyTelnyxSignature } from '../signatures';
import {
  ProviderError,
  type CallEvent,
  type MediaCodec,
  type MediaInbound,
  type TelephonyProviderAdapter,
  type VerifyResult,
  type WebhookReply,
  type WebhookRequest,
} from './types';
import type { TelnyxCredentials } from '../telephony-config';

const API = 'https://api.telnyx.com/v2';
const ACK: WebhookReply = { status: 200, contentType: 'application/json', body: '{"ok":true}' };

/** Telnyx speak voices (Provider.Model.Voice): Canadian English / French. */
export const TELNYX_VOICE: Record<string, string> = { 'en-US': 'Azure.en-CA-ClaraNeural', 'fr-CA': 'Azure.fr-CA-SylvieNeural' };

const header = (h: WebhookRequest['headers'], name: string): string => {
  const v = h[name] ?? h[name.toLowerCase()];
  return Array.isArray(v) ? v[0] ?? '' : v ?? '';
};

export function encodeClientState(state: Record<string, unknown>): string {
  return Buffer.from(JSON.stringify(state), 'utf8').toString('base64');
}

export function decodeClientState(raw: unknown): Record<string, unknown> | null {
  if (typeof raw !== 'string' || !raw || raw.length > 4096) return null;
  try {
    const v = JSON.parse(Buffer.from(raw, 'base64').toString('utf8'));
    return v && typeof v === 'object' && !Array.isArray(v) ? v : null;
  } catch {
    return null;
  }
}

export const telnyxMedia: MediaCodec = {
  parse(message: string): MediaInbound | null {
    let m: any;
    try { m = JSON.parse(message); } catch { return null; }
    switch (m?.event) {
      case 'connected': return { kind: 'connected' };
      case 'start': {
        const cs = decodeClientState(m.start?.client_state);
        return {
          kind: 'start',
          streamId: String(m.stream_id ?? ''),
          providerCallId: String(m.start?.call_control_id ?? ''),
          callToken: typeof cs?.t === 'string' ? cs.t : null,
        };
      }
      case 'media': {
        const p = typeof m.media?.payload === 'string' ? m.media.payload : '';
        return { kind: 'media', payload: Buffer.from(p, 'base64'), track: String(m.media?.track ?? 'inbound') };
      }
      case 'mark': return { kind: 'mark', name: String(m.mark?.name ?? '') };
      case 'dtmf': return { kind: 'dtmf', digit: String(m.dtmf?.digit ?? '') };
      case 'stop': return { kind: 'stop' };
      case 'error': return { kind: 'error', detail: String(m.payload?.title ?? m.payload?.code ?? 'error').slice(0, 80) };
      default: return { kind: 'other' };
    }
  },
  audio: (_streamId, mulaw) => JSON.stringify({ event: 'media', media: { payload: mulaw.toString('base64') } }),
  clear: () => JSON.stringify({ event: 'clear' }),
  mark: (_streamId, name) => JSON.stringify({ event: 'mark', mark: { name } }),
};

function phoneOf(v: any): string {
  return typeof v === 'string' ? v : typeof v?.phone_number === 'string' ? v.phone_number : '';
}

export function createTelnyxAdapter(creds: TelnyxCredentials): TelephonyProviderAdapter {
  async function call(method: 'GET' | 'POST' | 'DELETE', path: string, body?: Record<string, unknown>) {
    const res = await telephonyHttp().request({
      method,
      url: path.startsWith('https://') ? path : `${API}${path}`,
      headers: { Authorization: `Bearer ${creds.apiKey}`, Accept: 'application/json', ...(body ? { 'Content-Type': 'application/json' } : {}) },
      ...(body ? { body: JSON.stringify(body) } : {}),
    });
    if (res.status >= 400) {
      const code = Array.isArray(res.data?.errors) && res.data.errors[0]?.code ? String(res.data.errors[0].code) : null;
      throw new ProviderError(res.status, `Telnyx answered ${res.status}${code ? ` (code ${code})` : ''}`, code);
    }
    return res;
  }
  const action = (callId: string, name: string, body: Record<string, unknown>) =>
    call('POST', `/calls/${encodeURIComponent(callId)}/actions/${name}`, body);

  const speak = (callId: string, text: string, language: string, state: Record<string, unknown>) =>
    action(callId, 'speak', { payload: text.slice(0, 2900), voice: TELNYX_VOICE[language] ?? TELNYX_VOICE['en-US'], language: language === 'fr-CA' ? 'fr-CA' : 'en-US', client_state: encodeClientState(state) });

  return {
    id: 'telnyx',
    label: 'Telnyx',

    verifyWebhook(req: WebhookRequest): VerifyResult {
      const r = verifyTelnyxSignature({
        publicKeyB64: creds.publicKey,
        rawBody: req.rawBody,
        signatureB64: header(req.headers, 'telnyx-signature-ed25519'),
        timestamp: header(req.headers, 'telnyx-timestamp'),
      });
      if (!r.ok) return { ok: false, status: r.reason === 'missing' ? 401 : 403, reason: r.reason };
      let json: any;
      try { json = JSON.parse(req.rawBody.toString('utf8')); } catch { return { ok: false, status: 403, reason: 'unreadable body' }; }
      return { ok: true, replayKey: header(req.headers, 'telnyx-signature-ed25519'), json };
    },

    parseSms(v) {
      const d = v.json?.data;
      if (d?.event_type !== 'message.received') return null;
      const p = d.payload ?? {};
      const to = Array.isArray(p.to) ? phoneOf(p.to[0]) : phoneOf(p.to);
      const from = phoneOf(p.from);
      if (!p.id || !from || !to) return null;
      const auto = String(p.autoresponse_type ?? '').toUpperCase();
      return {
        providerMessageId: String(p.id),
        from,
        to,
        text: typeof p.text === 'string' ? p.text : '',
        segments: Math.max(1, Number(p.parts) || 1),
        providerHandledKeyword: auto === 'STOP' || auto === 'START' || auto === 'HELP' ? auto : null,
      };
    },

    parseSmsStatus(v) {
      const d = v.json?.data;
      if (d?.event_type !== 'message.sent' && d?.event_type !== 'message.finalized') return null;
      const p = d.payload ?? {};
      const st = String((Array.isArray(p.to) ? p.to[0]?.status : '') ?? '').toLowerCase();
      if (!p.id) return null;
      const status = st === 'delivered' ? 'delivered' : st === 'delivery_failed' ? 'undelivered' : st === 'sending_failed' ? 'failed' : 'sent';
      const code = Array.isArray(p.errors) && p.errors[0]?.code ? String(p.errors[0].code) : null;
      return { providerMessageId: String(p.id), status, errorCode: code };
    },

    parseCallEvent(v): CallEvent | null {
      const d = v.json?.data;
      const type = String(d?.event_type ?? '');
      if (!type.startsWith('call.') && !type.startsWith('streaming.')) return null;
      const p = d.payload ?? {};
      const id = String(p.call_control_id ?? '');
      if (!id) return null;
      const direction = p.direction === 'incoming' ? 'inbound' : 'outbound';
      let kind: CallEvent['kind'] = 'other';
      if (type === 'call.initiated') kind = direction === 'inbound' ? 'incoming' : 'status';
      else if (type === 'call.answered') kind = 'answered';
      else if (type === 'call.speak.ended') kind = 'speak_ended';
      else if (type === 'call.recording.saved') kind = 'recording';
      else if (type === 'call.hangup') kind = 'ended';
      else if (type.startsWith('streaming.')) kind = 'stream';
      let durationSec: number | undefined;
      if (type === 'call.hangup' && p.start_time && p.end_time) {
        const ms = Date.parse(p.end_time) - Date.parse(p.start_time);
        if (Number.isFinite(ms) && ms >= 0) durationSec = Math.round(ms / 1000);
      }
      const urls = p.recording_urls ?? p.public_recording_urls ?? {};
      return {
        kind,
        providerCallId: id,
        from: phoneOf(p.from),
        to: phoneOf(p.to),
        direction,
        status: type === 'call.hangup' ? String(p.hangup_cause ?? 'completed') : type,
        ...(durationSec !== undefined ? { durationSec } : {}),
        ...(kind === 'recording' ? { recording: { id: String(p.recording_id ?? ''), url: String(urls.wav ?? urls.mp3 ?? '') } } : {}),
        clientState: decodeClientState(p.client_state),
        eventId: String(d.id ?? `${id}:${type}`),
      };
    },

    async respondToCall(event, plan) {
      const state = { m: plan.mode === 'agent' ? 'agent' : plan.mode === 'voicemail' ? 'vm' : 'decline', c: plan.callRowId, ...(plan.mode === 'agent' ? { t: plan.callToken } : { l: plan.language }) };
      await action(event.providerCallId, 'answer', {
        client_state: encodeClientState(state),
        ...(plan.mode === 'agent'
          ? { stream_url: plan.mediaUrl, stream_track: 'inbound_track', stream_bidirectional_mode: 'rtp', stream_bidirectional_codec: 'PCMU' }
          : {}),
      });
      return ACK;
    },

    async continueCall(event, plan) {
      if (plan.mode === 'agent') return ACK;
      const state = { m: plan.mode === 'voicemail' ? 'vm' : 'decline', c: plan.callRowId, l: plan.language };
      if (event.kind === 'answered') {
        await speak(event.providerCallId, plan.sayText, plan.language, state);
      } else if (event.kind === 'speak_ended') {
        if (plan.mode === 'voicemail') {
          await action(event.providerCallId, 'record_start', {
            format: 'wav', channels: 'single', play_beep: true, max_length: Math.max(10, Math.min(600, plan.maxSeconds)), client_state: encodeClientState({ ...state, r: 1 }),
          });
        } else {
          await action(event.providerCallId, 'hangup', {});
        }
      }
      return ACK;
    },

    ack: () => ACK,

    async sendSms(input) {
      const res = await call('POST', '/messages', {
        from: input.from,
        to: input.to,
        text: input.text,
        ...(creds.messagingProfileId ? { messaging_profile_id: creds.messagingProfileId } : {}),
        ...(input.statusCallbackUrl ? { webhook_url: input.statusCallbackUrl } : {}),
      });
      const id = String(res.data?.data?.id ?? '');
      if (!id) throw new ProviderError(502, 'Telnyx returned no message id');
      return { providerMessageId: id };
    },

    async placeCall(input) {
      if (!creds.connectionId) throw new ProviderError(400, 'TELNYX_CONNECTION_ID is not set');
      const res = await call('POST', '/calls', {
        connection_id: creds.connectionId,
        to: input.to,
        from: input.from,
        timeout_secs: Math.max(5, Math.min(60, input.timeoutSec)),
        stream_url: input.mediaUrl,
        stream_track: 'inbound_track',
        stream_bidirectional_mode: 'rtp',
        stream_bidirectional_codec: 'PCMU',
        client_state: encodeClientState({ m: 'agent', c: input.callRowId, t: input.callToken }),
        webhook_url: input.statusCallbackUrl,
      });
      const id = String(res.data?.data?.call_control_id ?? '');
      if (!id) throw new ProviderError(502, 'Telnyx returned no call id');
      return { providerCallId: id };
    },

    async redirectToVoicemail(callId, plan) {
      await speak(callId, plan.sayText, plan.language, { m: 'vm', c: plan.callRowId, l: plan.language });
    },

    async hangup(callId) {
      await action(callId, 'hangup', {});
    },

    async lookupNumber(e164) {
      const res = await call('GET', `/phone_numbers?filter[phone_number]=${encodeURIComponent(e164)}`);
      const row = Array.isArray(res.data?.data) ? res.data.data.find((r: any) => r?.phone_number === e164) : null;
      return row ? { exists: true, providerNumberId: String(row.id ?? '') || null } : { exists: false };
    },

    async fetchRecording(ref) {
      // recording_urls are pre-signed download links: https only, Telnyx's or its storage host, and NO API key sent.
      const u = new URL(ref.url);
      if (u.protocol !== 'https:' || !(/(^|\.)telnyx\.com$/.test(u.hostname) || /(^|\.)amazonaws\.com$/.test(u.hostname))) {
        throw new ProviderError(400, 'recording URL is not a Telnyx download URL');
      }
      const res = await telephonyHttp().request({ method: 'GET', url: ref.url, headers: { Accept: '*/*' }, responseType: 'arraybuffer' });
      if (res.status >= 400) throw new ProviderError(res.status, `recording download answered ${res.status}`);
      return { audio: Buffer.from(res.data), mimeType: /\.mp3(\?|$)/i.test(ref.url) ? 'audio/mpeg' : 'audio/wav' };
    },

    async deleteRecording(ref) {
      if (ref.id) await call('DELETE', `/recordings/${encodeURIComponent(ref.id)}`);
    },

    media: telnyxMedia,
  };
}

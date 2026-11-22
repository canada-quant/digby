/**
 * SUP-7 telephony — the TWILIO adapter (Programmable Messaging, Programmable
 * Voice with bidirectional Media Streams). Verified against Twilio's docs:
 *
 *   signature    https://www.twilio.com/docs/usage/security (X-Twilio-Signature)
 *   media        https://www.twilio.com/docs/voice/media-streams/websocket-messages
 *                (connected / start / media / mark / dtmf / stop in; media / mark /
 *                clear out; audio/x-mulaw, 8000 Hz, mono, base64, no file header)
 *   <Stream>     https://www.twilio.com/docs/voice/twiml/stream — <Connect><Stream>
 *                is bidirectional; the url takes NO query string, so the call
 *                token rides a <Parameter> (it arrives in start.customParameters)
 *   opt-out      https://www.twilio.com/docs/messaging/tutorials/advanced-opt-out —
 *                Twilio answers STOP / START / HELP itself and blocks later sends
 *                (error 21610); the webhook still arrives, with OptOutType set.
 *   REST         api.twilio.com/2010-04-01/Accounts/{AccountSid}/Messages.json,
 *                Calls.json, Calls/{Sid}.json, IncomingPhoneNumbers.json,
 *                Recordings/{Sid}.json — HTTP Basic (AccountSid:AuthToken), form bodies.
 */

import { formEncode, telephonyHttp, xmlEscape } from './http';
import { parseFormBody, twilioUrlCandidates, verifyTwilioSignature, type FormParams } from '../signatures';
import {
  ProviderError,
  type CallEvent,
  type CallPlan,
  type MediaCodec,
  type MediaInbound,
  type TelephonyProviderAdapter,
  type VerifyResult,
  type WebhookReply,
  type WebhookRequest,
} from './types';
import type { TwilioCredentials } from '../telephony-config';

const API = 'https://api.twilio.com/2010-04-01';
const EMPTY_TWIML = '<?xml version="1.0" encoding="UTF-8"?><Response/>';
const TERMINAL = new Set(['completed', 'busy', 'failed', 'no-answer', 'canceled']);

const one = (v: string | string[] | undefined): string => (Array.isArray(v) ? v[0] ?? '' : v ?? '');
const header = (h: WebhookRequest['headers'], name: string): string => {
  const v = h[name] ?? h[name.toLowerCase()];
  return Array.isArray(v) ? v[0] ?? '' : v ?? '';
};
const twiml = (inner: string): WebhookReply => ({ status: 200, contentType: 'text/xml', body: `<?xml version="1.0" encoding="UTF-8"?><Response>${inner}</Response>` });

export function twilioVoicemailTwiml(plan: Extract<CallPlan, { mode: 'voicemail' }>, afterRecordUrl: string): string {
  return `<Say language="${xmlEscape(plan.language)}">${xmlEscape(plan.sayText)}</Say>`
    + `<Record maxLength="${Math.max(10, Math.min(600, plan.maxSeconds))}" playBeep="true" timeout="5" trim="trim-silence"`
    + ` action="${xmlEscape(afterRecordUrl)}" recordingStatusCallback="${xmlEscape(plan.recordingStatusUrl)}" recordingStatusCallbackEvent="completed"/>`
    + '<Hangup/>';
}

export function twilioStreamTwiml(mediaUrl: string, callToken: string): string {
  return `<Connect><Stream url="${xmlEscape(mediaUrl)}"><Parameter name="token" value="${xmlEscape(callToken)}"/></Stream></Connect>`;
}

export const twilioMedia: MediaCodec = {
  parse(message: string): MediaInbound | null {
    let m: any;
    try { m = JSON.parse(message); } catch { return null; }
    switch (m?.event) {
      case 'connected': return { kind: 'connected' };
      case 'start':
        return {
          kind: 'start',
          streamId: String(m.start?.streamSid ?? m.streamSid ?? ''),
          providerCallId: String(m.start?.callSid ?? ''),
          callToken: typeof m.start?.customParameters?.token === 'string' ? m.start.customParameters.token : null,
        };
      case 'media': {
        const p = typeof m.media?.payload === 'string' ? m.media.payload : '';
        return { kind: 'media', payload: Buffer.from(p, 'base64'), track: String(m.media?.track ?? 'inbound') };
      }
      case 'mark': return { kind: 'mark', name: String(m.mark?.name ?? '') };
      case 'dtmf': return { kind: 'dtmf', digit: String(m.dtmf?.digit ?? '') };
      case 'stop': return { kind: 'stop' };
      default: return { kind: 'other' };
    }
  },
  audio: (streamId, mulaw) => JSON.stringify({ event: 'media', streamSid: streamId, media: { payload: mulaw.toString('base64') } }),
  clear: (streamId) => JSON.stringify({ event: 'clear', streamSid: streamId }),
  mark: (streamId, name) => JSON.stringify({ event: 'mark', streamSid: streamId, mark: { name } }),
};

export function createTwilioAdapter(creds: TwilioCredentials, opts: { afterRecordUrl: () => string }): TelephonyProviderAdapter {
  const auth = `Basic ${Buffer.from(`${creds.accountSid}:${creds.authToken}`).toString('base64')}`;
  const acct = `${API}/Accounts/${encodeURIComponent(creds.accountSid)}`;

  async function call(method: 'GET' | 'POST' | 'DELETE', url: string, form?: Record<string, any>, responseType: 'json' | 'arraybuffer' = 'json') {
    const res = await telephonyHttp().request({
      method,
      url,
      headers: { Authorization: auth, ...(form ? { 'Content-Type': 'application/x-www-form-urlencoded' } : {}), Accept: responseType === 'json' ? 'application/json' : '*/*' },
      ...(form ? { body: formEncode(form) } : {}),
      responseType,
    });
    if (res.status >= 400) {
      const code = res.data && typeof res.data === 'object' && 'code' in res.data ? String((res.data as any).code) : null;
      throw new ProviderError(res.status, `Twilio answered ${res.status}${code ? ` (code ${code})` : ''}`, code);
    }
    return res;
  }

  return {
    id: 'twilio',
    label: 'Twilio',

    verifyWebhook(req: WebhookRequest): VerifyResult {
      const sig = header(req.headers, 'x-twilio-signature');
      if (!sig) return { ok: false, status: 401, reason: 'missing signature' };
      const form: FormParams = /x-www-form-urlencoded/i.test(header(req.headers, 'content-type')) || req.rawBody.length
        ? parseFormBody(req.rawBody)
        : {};
      const ok = verifyTwilioSignature({ authToken: creds.authToken, urlCandidates: twilioUrlCandidates(req.url), params: form, header: sig });
      if (!ok) return { ok: false, status: 403, reason: 'bad signature' };
      if (one(form.AccountSid) && one(form.AccountSid) !== creds.accountSid) return { ok: false, status: 403, reason: 'another account' };
      return { ok: true, replayKey: sig, form };
    },

    parseSms(v) {
      const f = v.form ?? {};
      const sid = one(f.MessageSid) || one(f.SmsSid);
      if (!sid || !one(f.From) || !one(f.To)) return null;
      const opt = one(f.OptOutType).toUpperCase();
      return {
        providerMessageId: sid,
        from: one(f.From),
        to: one(f.To),
        text: one(f.Body),
        segments: Math.max(1, Number(one(f.NumSegments)) || 1),
        providerHandledKeyword: opt === 'STOP' || opt === 'START' || opt === 'HELP' ? opt : null,
      };
    },

    parseSmsStatus(v) {
      const f = v.form ?? {};
      const sid = one(f.MessageSid);
      const st = one(f.MessageStatus).toLowerCase();
      if (!sid || !st) return null;
      const status = st === 'delivered' ? 'delivered' : st === 'undelivered' ? 'undelivered' : st === 'failed' ? 'failed' : 'sent';
      return { providerMessageId: sid, status, errorCode: one(f.ErrorCode) || null };
    },

    parseCallEvent(v): CallEvent | null {
      const f = v.form ?? {};
      const sid = one(f.CallSid);
      if (!sid) return null;
      const status = one(f.CallStatus).toLowerCase();
      const direction = one(f.Direction).toLowerCase().startsWith('outbound') ? 'outbound' : 'inbound';
      const recSid = one(f.RecordingSid);
      const kind = recSid ? 'recording' : TERMINAL.has(status) ? 'ended' : direction === 'inbound' && (status === 'ringing' || status === '') ? 'incoming' : 'status';
      return {
        kind,
        providerCallId: sid,
        from: one(f.From),
        to: one(f.To),
        direction,
        status,
        ...(one(f.CallDuration) ? { durationSec: Math.max(0, Number(one(f.CallDuration)) || 0) } : {}),
        ...(recSid ? { recording: { id: recSid, url: one(f.RecordingUrl), durationSec: Number(one(f.RecordingDuration)) || 0 } } : {}),
        clientState: null,
        eventId: `${sid}:${kind}:${status}:${recSid}`,
      };
    },

    async respondToCall(_event, plan) {
      if (plan.mode === 'agent') return twiml(twilioStreamTwiml(plan.mediaUrl, plan.callToken));
      if (plan.mode === 'voicemail') return twiml(twilioVoicemailTwiml(plan, opts.afterRecordUrl()));
      return twiml(`<Say language="${xmlEscape(plan.language)}">${xmlEscape(plan.sayText)}</Say><Hangup/>`);
    },

    async continueCall() {
      return { status: 200, contentType: 'text/xml', body: EMPTY_TWIML };
    },

    ack(): WebhookReply {
      return { status: 200, contentType: 'text/xml', body: EMPTY_TWIML };
    },

    async sendSms(input) {
      const res = await call('POST', `${acct}/Messages.json`, { To: input.to, From: input.from, Body: input.text, StatusCallback: input.statusCallbackUrl ?? undefined });
      const sid = String(res.data?.sid ?? '');
      if (!sid) throw new ProviderError(502, 'Twilio returned no message sid');
      return { providerMessageId: sid };
    },

    async placeCall(input) {
      const res = await call('POST', `${acct}/Calls.json`, {
        To: input.to,
        From: input.from,
        Twiml: `<Response>${twilioStreamTwiml(input.mediaUrl, input.callToken)}</Response>`,
        StatusCallback: input.statusCallbackUrl,
        StatusCallbackEvent: ['answered', 'completed'],
        Timeout: Math.max(5, Math.min(60, input.timeoutSec)),
      });
      const sid = String(res.data?.sid ?? '');
      if (!sid) throw new ProviderError(502, 'Twilio returned no call sid');
      return { providerCallId: sid };
    },

    async redirectToVoicemail(callSid, plan) {
      await call('POST', `${acct}/Calls/${encodeURIComponent(callSid)}.json`, { Twiml: `<Response>${twilioVoicemailTwiml(plan, opts.afterRecordUrl())}</Response>` });
    },

    async hangup(callSid) {
      await call('POST', `${acct}/Calls/${encodeURIComponent(callSid)}.json`, { Status: 'completed' });
    },

    async lookupNumber(e164) {
      const res = await call('GET', `${acct}/IncomingPhoneNumbers.json?PhoneNumber=${encodeURIComponent(e164)}`);
      const row = Array.isArray(res.data?.incoming_phone_numbers) ? res.data.incoming_phone_numbers.find((r: any) => r?.phone_number === e164) : null;
      return row ? { exists: true, providerNumberId: String(row.sid ?? '') || null } : { exists: false };
    },

    async fetchRecording(ref) {
      // Only Twilio's own API host, with the account's credentials (never a URL from elsewhere).
      const u = new URL(ref.url);
      if (u.protocol !== 'https:' || u.hostname !== 'api.twilio.com') throw new ProviderError(400, 'recording URL is not a Twilio API URL');
      const res = await call('GET', `${ref.url.replace(/\.(wav|mp3)$/i, '')}.wav`, undefined, 'arraybuffer');
      return { audio: Buffer.from(res.data), mimeType: 'audio/wav' };
    },

    async deleteRecording(ref) {
      await call('DELETE', `${acct}/Recordings/${encodeURIComponent(ref.id)}.json`);
    },

    media: twilioMedia,
  };
}

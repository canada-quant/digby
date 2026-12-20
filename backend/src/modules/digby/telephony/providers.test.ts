/**
 * SUP-7 — the provider adapters' wire shapes, against a recording HTTP layer
 * (no live provider call). The shapes follow each vendor's published docs
 * (see the adapter headers): Twilio REST 2010-04-01 form bodies with Basic
 * auth, TwiML <Connect><Stream>/<Say>/<Record>; Telnyx v2 JSON with a Bearer
 * key, Call Control answer / speak / record_start / hangup, the Messages API;
 * both media-stream framings.
 */

import { __setTelephonyHttpForTests } from './providers/http';
import { createTelnyxAdapter, decodeClientState, encodeClientState, telnyxMedia } from './providers/telnyx';
import { createTwilioAdapter, twilioMedia } from './providers/twilio';
import type { CallEvent } from './providers/types';

let requests: Array<{ method: string; url: string; headers: Record<string, string>; body?: string }>;
beforeEach(() => {
  requests = [];
  __setTelephonyHttpForTests({
    async request(input) {
      requests.push({ method: input.method, url: input.url, headers: input.headers, body: input.body });
      if (input.url.includes('amazonaws.com')) return { status: 200, data: Buffer.from('RIFF') };
      if (input.url.includes('api.twilio.com')) return { status: 201, data: { sid: 'SM00000000000000000000000000000001', incoming_phone_numbers: [{ sid: 'PN1', phone_number: '+15145550100' }] } };
      return { status: 200, data: { data: [{ id: 'pn-1', phone_number: '+15145550100' }] } };
    },
  });
});
afterAll(() => __setTelephonyHttpForTests(null));

const SID = `AC${'0123456789abcdef'.repeat(2)}`;
const twilio = () => createTwilioAdapter({ accountSid: SID, authToken: ['t', 'o', 'k'].join('') }, { afterRecordUrl: () => 'https://d.test/after' });
const telnyx = () => createTelnyxAdapter({ apiKey: ['KEY', 'x'].join('_'), publicKey: Buffer.alloc(32).toString('base64'), connectionId: 'conn-1', messagingProfileId: 'mp-1' });
const ev = (over: Partial<CallEvent> = {}): CallEvent => ({ kind: 'answered', providerCallId: 'v3:c1', from: '+15145550123', to: '+15145550100', direction: 'inbound', eventId: 'e', ...over });

describe('Twilio', () => {
  it('sends a text: POST Messages.json, form To / From / Body, Basic auth', async () => {
    const r = await twilio().sendSms({ from: '+15145550100', to: '+15145550123', text: 'Hi', statusCallbackUrl: 'https://d.test/s' });
    expect(r.providerMessageId).toBe('SM00000000000000000000000000000001');
    expect(requests[0]).toMatchObject({ method: 'POST', url: `https://api.twilio.com/2010-04-01/Accounts/${SID}/Messages.json` });
    expect(requests[0].headers.Authorization).toBe(`Basic ${Buffer.from(`${SID}:tok`).toString('base64')}`);
    expect(Object.fromEntries(new URLSearchParams(requests[0].body))).toEqual({ To: '+15145550123', From: '+15145550100', Body: 'Hi', StatusCallback: 'https://d.test/s' });
  });

  it('places a call with inline TwiML <Connect><Stream> and the token as a <Parameter>', async () => {
    await twilio().placeCall({ from: '+15145550100', to: '+15145550123', callToken: 'tok.1.sig', callRowId: 'c', mediaUrl: 'wss://d.test/m', statusCallbackUrl: 'https://d.test/st', timeoutSec: 30 });
    const form = new URLSearchParams(requests[0].body);
    expect(requests[0].url).toBe(`https://api.twilio.com/2010-04-01/Accounts/${SID}/Calls.json`);
    expect(form.get('Twiml')).toBe('<Response><Connect><Stream url="wss://d.test/m"><Parameter name="token" value="tok.1.sig"/></Stream></Connect></Response>');
    expect(form.getAll('StatusCallbackEvent')).toEqual(['answered', 'completed']);
    expect(form.get('Timeout')).toBe('30');
  });

  it('hangs up / redirects a live call through Calls/{Sid}.json; looks a number up in the account', async () => {
    const t = twilio();
    await t.hangup('CA1');
    expect(requests[0]).toMatchObject({ url: `https://api.twilio.com/2010-04-01/Accounts/${SID}/Calls/CA1.json`, body: 'Status=completed' });
    await t.redirectToVoicemail('CA1', { mode: 'voicemail', sayText: 'Leave a message', language: 'en-US', callRowId: 'c', recordingStatusUrl: 'https://d.test/rec', maxSeconds: 120 });
    expect(new URLSearchParams(requests[1].body).get('Twiml')).toMatch(/^<Response><Say language="en-US">Leave a message<\/Say><Record maxLength="120"/);
    expect(await t.lookupNumber('+15145550100')).toEqual({ exists: true, providerNumberId: 'PN1' });
    expect(requests[2].url).toBe(`https://api.twilio.com/2010-04-01/Accounts/${SID}/IncomingPhoneNumbers.json?PhoneNumber=%2B15145550100`);
  });

  it('refuses to fetch a recording from anywhere but Twilio\'s API host', async () => {
    await expect(twilio().fetchRecording({ id: 'RE1', url: 'https://evil.example/RE1' })).rejects.toThrow(/not a Twilio API URL/);
    expect(requests).toEqual([]);
  });

  it('media framing: parses connected / start (token) / media / mark / stop; encodes media, clear and mark with the stream sid', () => {
    expect(twilioMedia.parse('{"event":"connected","protocol":"Call","version":"1.0.0"}')).toEqual({ kind: 'connected' });
    expect(twilioMedia.parse(JSON.stringify({ event: 'start', start: { streamSid: 'MZ1', callSid: 'CA1', customParameters: { token: 'abc' } }, streamSid: 'MZ1' }))).toEqual({ kind: 'start', streamId: 'MZ1', providerCallId: 'CA1', callToken: 'abc' });
    expect(twilioMedia.parse(JSON.stringify({ event: 'media', media: { track: 'inbound', payload: Buffer.from([1, 2]).toString('base64') } }))).toEqual({ kind: 'media', payload: Buffer.from([1, 2]), track: 'inbound' });
    expect(twilioMedia.parse('{"event":"mark","mark":{"name":"pb-1"}}')).toEqual({ kind: 'mark', name: 'pb-1' });
    expect(twilioMedia.parse('not json')).toBeNull();
    expect(JSON.parse(twilioMedia.audio('MZ1', Buffer.from([255])))).toEqual({ event: 'media', streamSid: 'MZ1', media: { payload: '/w==' } });
    expect(JSON.parse(twilioMedia.clear('MZ1'))).toEqual({ event: 'clear', streamSid: 'MZ1' });
    expect(JSON.parse(twilioMedia.mark('MZ1', 'pb-2'))).toEqual({ event: 'mark', streamSid: 'MZ1', mark: { name: 'pb-2' } });
  });
});

describe('Telnyx', () => {
  it('sends a text: POST /v2/messages JSON with the messaging profile, Bearer key', async () => {
    await telnyx().sendSms({ from: '+15145550100', to: '+15145550123', text: 'Hi' }).catch(() => undefined);
    expect(requests[0]).toMatchObject({ method: 'POST', url: 'https://api.telnyx.com/v2/messages' });
    expect(requests[0].headers.Authorization).toBe('Bearer KEY_x');
    expect(JSON.parse(requests[0].body!)).toEqual({ from: '+15145550100', to: '+15145550123', text: 'Hi', messaging_profile_id: 'mp-1' });
  });

  it('dials with the Call Control application and bidirectional PCMU streaming', async () => {
    await telnyx().placeCall({ from: '+15145550100', to: '+15145550123', callToken: 'tok', callRowId: 'row-1', mediaUrl: 'wss://d.test/m?token=tok', statusCallbackUrl: 'https://d.test/w', timeoutSec: 30 }).catch(() => undefined);
    const body = JSON.parse(requests[0].body!);
    expect(requests[0].url).toBe('https://api.telnyx.com/v2/calls');
    expect(body).toMatchObject({ connection_id: 'conn-1', to: '+15145550123', from: '+15145550100', stream_url: 'wss://d.test/m?token=tok', stream_track: 'inbound_track', stream_bidirectional_mode: 'rtp', stream_bidirectional_codec: 'PCMU', timeout_secs: 30, webhook_url: 'https://d.test/w' });
    expect(decodeClientState(body.client_state)).toEqual({ m: 'agent', c: 'row-1', t: 'tok' });
  });

  it('voicemail by command chaining: answer → speak (a Canadian voice) → record_start; decline → hang up', async () => {
    const t = telnyx();
    const vm = { mode: 'voicemail' as const, sayText: 'Leave a message', language: 'en-US', callRowId: 'row', recordingStatusUrl: '', maxSeconds: 120 };
    await t.respondToCall(ev({ kind: 'incoming' }), vm);
    await t.continueCall(ev({ kind: 'answered' }), vm);
    await t.continueCall(ev({ kind: 'speak_ended' }), vm);
    expect(requests.map((r) => r.url)).toEqual([
      'https://api.telnyx.com/v2/calls/v3%3Ac1/actions/answer',
      'https://api.telnyx.com/v2/calls/v3%3Ac1/actions/speak',
      'https://api.telnyx.com/v2/calls/v3%3Ac1/actions/record_start',
    ]);
    expect(JSON.parse(requests[1].body!)).toMatchObject({ payload: 'Leave a message', voice: 'Azure.en-CA-ClaraNeural', language: 'en-US' });
    expect(JSON.parse(requests[2].body!)).toMatchObject({ format: 'wav', channels: 'single', play_beep: true, max_length: 120 });
    requests = [];
    const decline = { mode: 'decline' as const, sayText: 'Goodbye', language: 'fr-CA', callRowId: 'row' };
    await t.continueCall(ev({ kind: 'answered' }), decline);
    await t.continueCall(ev({ kind: 'speak_ended' }), decline);
    expect(JSON.parse(requests[0].body!).voice).toBe('Azure.fr-CA-SylvieNeural');
    expect(requests[1].url).toBe('https://api.telnyx.com/v2/calls/v3%3Ac1/actions/hangup');
  });

  it('downloads a recording without sending the API key, and only from Telnyx\'s or its storage host', async () => {
    await telnyx().fetchRecording({ id: 'r1', url: 'https://s3.amazonaws.com/telnyx/r1.wav?sig=x' });
    expect(requests[0].headers.Authorization).toBeUndefined();
    await expect(telnyx().fetchRecording({ id: 'r1', url: 'https://evil.example/r1.wav' })).rejects.toThrow(/not a Telnyx download URL/);
  });

  it('media framing: start carries the token in client_state; media / clear / mark have no stream id', () => {
    const cs = encodeClientState({ m: 'agent', c: 'row', t: 'tok' });
    expect(telnyxMedia.parse(JSON.stringify({ event: 'start', stream_id: 'S1', start: { call_control_id: 'v3:c1', client_state: cs, media_format: { encoding: 'PCMU', sample_rate: 8000, channels: 1 } } })))
      .toEqual({ kind: 'start', streamId: 'S1', providerCallId: 'v3:c1', callToken: 'tok' });
    expect(telnyxMedia.parse('{"event":"error","payload":{"code":100003,"title":"malformed_frame"}}')).toEqual({ kind: 'error', detail: 'malformed_frame' });
    expect(JSON.parse(telnyxMedia.audio('S1', Buffer.from([255])))).toEqual({ event: 'media', media: { payload: '/w==' } });
    expect(JSON.parse(telnyxMedia.clear('S1'))).toEqual({ event: 'clear' });
    expect(JSON.parse(telnyxMedia.mark('S1', 'pb-1'))).toEqual({ event: 'mark', mark: { name: 'pb-1' } });
  });

  it('looks a number up in the account', async () => {
    expect(await telnyx().lookupNumber('+15145550100')).toEqual({ exists: true, providerNumberId: 'pn-1' });
    expect(requests[0].url).toBe('https://api.telnyx.com/v2/phone_numbers?filter[phone_number]=%2B15145550100');
  });
});

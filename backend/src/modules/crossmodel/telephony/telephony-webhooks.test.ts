/**
 * SUP-7 — the provider webhooks over real HTTP (app.listen(0) + fetch), with
 * the REAL Twilio and Telnyx adapters, the raw-body middleware and the
 * signature checks; the provider REST layer is a recording fake (no live
 * provider call), prisma the in-memory fake, the run queue / inbox / seats
 * fake seams.
 *
 * Pins:
 *  - telephony off → 503; air-gapped → 404; the other provider's path → 404;
 *  - TWILIO: a good X-Twilio-Signature over the public URL + params is
 *    accepted; a wrong one 403; a missing one 401; the same signed request
 *    again 409 (replay); a number that is not ours 404 (after the signature);
 *  - an incoming call from the owner (speech ready) → <Connect><Stream> to the
 *    wss media URL with the call token as a <Parameter> (no query string);
 *    speech stack down → voicemail TwiML whose <Say> discloses the AI and the
 *    transcription and <Record> calls back; an unknown caller (policy ignore)
 *    → a decline that still discloses; a child owner's number → "not
 *    available";
 *  - the recording callback → the recording fetched with the account's
 *    credentials, transcribed, an inbox card, and DELETED at Twilio;
 *  - the status callback finishes the call (duration, cost estimate);
 *  - a STOP text gets the opt-out stored and (no OptOutType) Digby's reply
 *    sent through Twilio's Messages API (form: To, From, Body);
 *  - TELNYX: an Ed25519-signed message.received is accepted; a stale
 *    timestamp, a wrong signature and a replay are refused; call.initiated
 *    from the owner → the Call Control answer command with stream_url,
 *    stream_track, stream_bidirectional_mode rtp, codec PCMU and client_state.
 */

import type { TelDb } from './telephony.testkit';

let mockDb: TelDb;
jest.mock('../../../config/database', () => {
  const { makeTelPrisma } = jest.requireActual('./telephony.testkit');
  return { __esModule: true, default: makeTelPrisma(() => mockDb) };
});
jest.mock('../../../utils/logger', () => ({ __esModule: true, default: { info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() } }));

import express from 'express';
import { generateKeyPairSync, sign } from 'crypto';
import { Server } from 'http';
import { AddressInfo } from 'net';
import { __setTelephonyHttpForTests } from './providers/http';
import { __setTelephonyCounterStoreForTests, memoryCounterStore } from './rate';
import { __setReplayStoreForTests, twilioSignature } from './signatures';
import { __setTelephonyOpsForTests } from './telephony-ops';
import { telephonyRawBody } from './telephony-webhooks';
import router from './telephony-webhooks.routes';
import { __setSpeechReadyForTests } from './voice-calls';
import { AGENT_NUMBER, ALICE, ALICE_PHONE, FRIEND, HOME, KID_NUMBER, STRANGER, fakeOps, seedTelDb, twilioEnv, type OpsLog } from './telephony.testkit';

const saved = { ...process.env };
let server: Server;
let base: string;
let log: OpsLog;
let requests: Array<{ method: string; url: string; headers: Record<string, string>; body?: string }>;
const PUBLIC = 'https://digby.example.test';
const P = '/api/crossmodel/telephony/webhooks';

function buildApp() {
  const app = express();
  app.use('/api/crossmodel/telephony/webhooks', telephonyRawBody);
  app.use(express.json());
  app.use(express.urlencoded({ extended: true }));
  app.use('/api/crossmodel', router);
  return app;
}

beforeAll(async () => {
  server = buildApp().listen(0, '127.0.0.1');
  await new Promise<void>((r) => server.on('listening', r));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});
afterAll(async () => {
  await new Promise((r) => server.close(r));
  process.env = saved;
  __setTelephonyHttpForTests(null);
  __setTelephonyOpsForTests(null);
  __setReplayStoreForTests(null);
  __setTelephonyCounterStoreForTests(null);
  __setSpeechReadyForTests(null);
});

beforeEach(() => {
  process.env = { ...saved, ...twilioEnv() };
  delete process.env.DIGBY_AIRGAP;
  mockDb = seedTelDb();
  requests = [];
  let n = 0;
  __setTelephonyHttpForTests({
    async request(input) {
      requests.push({ method: input.method, url: input.url, headers: input.headers, body: input.body });
      if (input.url.includes('/Recordings/') && input.method === 'GET') return { status: 200, data: Buffer.from('RIFF....WAVE'), headers: {} };
      if (input.url.endsWith('/Messages.json')) return { status: 201, data: { sid: `SM${String(++n).padStart(32, '0')}` } };
      if (input.url.startsWith('https://api.telnyx.com')) return { status: 200, data: { data: { id: `tx-${++n}`, call_control_id: 'v3:x' } } };
      return { status: 200, data: {} };
    },
  });
  const seen = new Set<string>();
  __setReplayStoreForTests({ async claim(k) { if (seen.has(k)) return false; seen.add(k); return true; } });
  __setTelephonyCounterStoreForTests(memoryCounterStore());
  const f = fakeOps(() => mockDb, { transcribe: async () => 'Please call me back about the order' });
  log = f.log;
  __setTelephonyOpsForTests(f.ops);
  __setSpeechReadyForTests(async () => true);
});

async function twilioPost(path: string, params: Record<string, string>, opts: { sign?: 'good' | 'bad' | 'none'; reuse?: string } = {}) {
  const url = `${PUBLIC}${P}${path}`;
  const body = new URLSearchParams(params).toString();
  const sig = opts.sign === 'bad' ? 'AAAAAAAAAAAAAAAAAAAAAAAAAAA=' : twilioSignature(process.env.TWILIO_AUTH_TOKEN!, url, params);
  const res = await fetch(`${base}${P}${path}`, {
    method: 'POST',
    headers: { 'content-type': 'application/x-www-form-urlencoded', ...(opts.sign === 'none' ? {} : { 'x-twilio-signature': opts.reuse ?? sig }) },
    body,
  });
  return { status: res.status, text: await res.text() };
}

const smsParams = (over: Record<string, string> = {}) => ({
  AccountSid: process.env.TWILIO_ACCOUNT_SID!, MessageSid: `SM${Math.random().toString(16).slice(2).padEnd(32, '0').slice(0, 32)}`, From: ALICE_PHONE, To: AGENT_NUMBER, Body: 'Book the usual table', NumSegments: '1', ...over,
});
const voiceParams = (over: Record<string, string> = {}) => ({
  AccountSid: process.env.TWILIO_ACCOUNT_SID!, CallSid: `CA${Math.random().toString(16).slice(2).padEnd(32, '0').slice(0, 32)}`, From: ALICE_PHONE, To: AGENT_NUMBER, Direction: 'inbound', CallStatus: 'ringing', ...over,
});

describe('posture', () => {
  it('telephony off → 503; air-gapped → 404; the other provider\'s path → 404', async () => {
    delete process.env.TELEPHONY_PROVIDER;
    expect((await twilioPost('/twilio/sms', smsParams())).status).toBe(503);
    process.env.TELEPHONY_PROVIDER = 'twilio';
    process.env.DIGBY_AIRGAP = '1';
    expect((await twilioPost('/twilio/sms', smsParams())).status).toBe(404);
    delete process.env.DIGBY_AIRGAP;
    const r = await fetch(`${base}${P}/telnyx`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}' });
    expect(r.status).toBe(404);
    expect(log.runs).toEqual([]);
  });
});

describe('Twilio webhooks', () => {
  it('a good signature is accepted and the owner\'s text is handed off; bad 403, missing 401, replay 409', async () => {
    const p = smsParams();
    const ok = await twilioPost('/twilio/sms', p);
    expect(ok.status).toBe(200);
    expect(ok.text).toBe('<?xml version="1.0" encoding="UTF-8"?><Response/>');
    expect(log.runs).toHaveLength(1);
    expect(log.runs[0]).toMatchObject({ ownerId: ALICE, chatId: HOME });
    expect((await twilioPost('/twilio/sms', smsParams(), { sign: 'bad' })).status).toBe(403);
    expect((await twilioPost('/twilio/sms', smsParams(), { sign: 'none' })).status).toBe(401);
    expect((await twilioPost('/twilio/sms', p)).status).toBe(409);
    expect(log.runs).toHaveLength(1);
  });

  it('a signed request for a number that is not ours → 404', async () => {
    expect((await twilioPost('/twilio/sms', smsParams({ To: '+15145559999' }))).status).toBe(404);
  });

  it('STOP: the opt-out is stored and Digby\'s reply goes through the Messages API (To, From, Body)', async () => {
    expect((await twilioPost('/twilio/sms', smsParams({ From: STRANGER, Body: 'STOP' }))).status).toBe(200);
    expect(mockDb.telephonyOptOut.map((o) => o.e164)).toEqual([STRANGER]);
    const send = requests.find((r) => r.url.endsWith('/Messages.json'))!;
    expect(send.url).toBe(`https://api.twilio.com/2010-04-01/Accounts/${process.env.TWILIO_ACCOUNT_SID}/Messages.json`);
    expect(send.headers.Authorization).toMatch(/^Basic /);
    const form = new URLSearchParams(send.body);
    expect({ To: form.get('To'), From: form.get('From') }).toEqual({ To: STRANGER, From: AGENT_NUMBER });
    expect(form.get('Body')).toMatch(/no more texts/);
    // The carrier answered it (OptOutType): no second reply.
    requests = [];
    await twilioPost('/twilio/sms', smsParams({ From: FRIEND, Body: 'STOP', OptOutType: 'STOP' }));
    expect(requests.filter((r) => r.url.endsWith('/Messages.json'))).toEqual([]);
  });

  it('an incoming call from the owner (speech ready) → <Connect><Stream> with the token as a <Parameter>', async () => {
    const r = await twilioPost('/twilio/voice', voiceParams());
    expect(r.status).toBe(200);
    expect(r.text).toMatch(/^<\?xml version="1.0" encoding="UTF-8"\?><Response><Connect><Stream url="wss:\/\/digby\.example\.test\/api\/crossmodel\/telephony\/media\/twilio"><Parameter name="token" value="[0-9a-f-]{36}\.\d+\.[A-Za-z0-9_-]{32}"\/><\/Stream><\/Connect><\/Response>$/);
    expect(mockDb.telephonyCall[0]).toMatchObject({ direction: 'inbound', callerKind: 'owner', mode: 'agent', status: 'ringing', ownerId: ALICE });
  });

  it('the speech stack down → voicemail TwiML that discloses the AI and the transcription, and records', async () => {
    __setSpeechReadyForTests(async () => false);
    const r = await twilioPost('/twilio/voice', voiceParams());
    expect(r.text).toContain('<Say language="en-US">Hello, you&apos;ve reached Ana, an AI assistant. This call is transcribed.');
    expect(r.text).toContain(`<Record maxLength="120" playBeep="true" timeout="5" trim="trim-silence" action="${PUBLIC}${P}/twilio/status?step=after-record" recordingStatusCallback="${PUBLIC}${P}/twilio/recording" recordingStatusCallbackEvent="completed"/>`);
    expect(mockDb.telephonyCall[0].mode).toBe('voicemail');
  });

  it('an unknown caller (policy ignore) is declined — still with the disclosure; a child owner\'s number is "not available"', async () => {
    const r = await twilioPost('/twilio/voice', voiceParams({ From: STRANGER }));
    expect(r.text).toContain('an AI assistant. This call is transcribed. This line only takes calls from people who have been added to it.');
    expect(r.text).toContain('<Hangup/>');
    const kid = await twilioPost('/twilio/voice', voiceParams({ To: KID_NUMBER }));
    expect(kid.text).toContain('Sorry, this number is not available.');
    expect(mockDb.telephonyCall.map((c) => c.mode)).toEqual(['declined', 'declined']);
  });

  it('the recording callback: fetched with the account\'s credentials, transcribed into the inbox, deleted at Twilio', async () => {
    __setSpeechReadyForTests(async () => false);
    const v = voiceParams();
    await twilioPost('/twilio/voice', v);
    const rec = await twilioPost('/twilio/recording', {
      AccountSid: process.env.TWILIO_ACCOUNT_SID!, CallSid: v.CallSid, RecordingSid: 'RE0123', RecordingUrl: `https://api.twilio.com/2010-04-01/Accounts/${process.env.TWILIO_ACCOUNT_SID}/Recordings/RE0123`, RecordingStatus: 'completed', RecordingDuration: '12',
    });
    expect(rec.status).toBe(200);
    await new Promise((r) => setTimeout(r, 30));
    const get = requests.find((x) => x.method === 'GET' && x.url.includes('/Recordings/RE0123'))!;
    expect(get.url).toMatch(/Recordings\/RE0123\.wav$/);
    expect(get.headers.Authorization).toMatch(/^Basic /);
    expect(requests.some((x) => x.method === 'DELETE' && x.url.endsWith('/Recordings/RE0123.json'))).toBe(true);
    expect(log.inbox).toHaveLength(1);
    expect(log.inbox[0].question).toBe('Voicemail from your verified phone to Ana\'s number');
    expect(log.inbox[0].context).toContain('«Please call me back about the order»');
    expect(mockDb.telephonyCall[0]).toMatchObject({ voicemailState: 'transcribed', status: 'voicemail' });
  });

  it('the status callback finishes the call with its duration and a cost estimate', async () => {
    const v = voiceParams();
    await twilioPost('/twilio/voice', v);
    await twilioPost('/twilio/status', { AccountSid: process.env.TWILIO_ACCOUNT_SID!, CallSid: v.CallSid, CallStatus: 'completed', CallDuration: '95', From: ALICE_PHONE, To: AGENT_NUMBER, Direction: 'inbound' });
    expect(mockDb.telephonyCall[0]).toMatchObject({ status: 'completed', durationSec: 95, costEstimateMicros: 2 * 14_000 });
  });
});

describe('Telnyx webhooks', () => {
  const { privateKey, publicKey } = generateKeyPairSync('ed25519');
  const pub = Buffer.from((publicKey.export({ format: 'jwk' }) as any).x, 'base64url').toString('base64');

  beforeEach(() => {
    process.env.TELEPHONY_PROVIDER = 'telnyx';
    process.env.TELNYX_API_KEY = ['KEY', 'fake', 'for', 'tests'].join('_');
    process.env.TELNYX_PUBLIC_KEY = pub;
    process.env.TELNYX_CONNECTION_ID = 'conn-1';
  });

  async function telnyxPost(payload: unknown, opts: { ts?: number; tamper?: boolean; sig?: string } = {}) {
    const raw = JSON.stringify(payload);
    const ts = opts.ts ?? Math.floor(Date.now() / 1000);
    const sig = opts.sig ?? sign(null, Buffer.from(`${ts}|${raw}`), privateKey).toString('base64');
    const res = await fetch(`${base}${P}/telnyx`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'telnyx-signature-ed25519': sig, 'telnyx-timestamp': String(ts) },
      body: opts.tamper ? raw.replace('table', 'tablE') : raw,
    });
    return { status: res.status, sig };
  }

  const message = (id: string) => ({ data: { event_type: 'message.received', id: `evt-${id}`, payload: { id, from: { phone_number: ALICE_PHONE }, to: [{ phone_number: AGENT_NUMBER }], text: 'Book the usual table' } } });

  it('a signed message.received is accepted; stale, tampered and replayed are refused', async () => {
    const ok = await telnyxPost(message('m1'));
    expect(ok.status).toBe(200);
    expect(log.runs).toHaveLength(1);
    expect((await telnyxPost(message('m2'), { ts: Math.floor(Date.now() / 1000) - 600 })).status).toBe(403);
    expect((await telnyxPost(message('m3'), { tamper: true })).status).toBe(403);
    // The same signed request again.
    const raw = message('m4');
    const ts = Math.floor(Date.now() / 1000);
    const first = await telnyxPost(raw, { ts });
    expect(first.status).toBe(200);
    expect((await telnyxPost(raw, { ts, sig: first.sig })).status).toBe(409);
    expect(log.runs).toHaveLength(2);
  });

  it('call.initiated from the owner → the Call Control answer command with bidirectional PCMU streaming', async () => {
    const r = await telnyxPost({ data: { event_type: 'call.initiated', id: 'evt-c1', payload: { call_control_id: 'v3:call-1', direction: 'incoming', from: ALICE_PHONE, to: AGENT_NUMBER } } });
    expect(r.status).toBe(200);
    const answer = requests.find((x) => x.url === 'https://api.telnyx.com/v2/calls/v3%3Acall-1/actions/answer')!;
    expect(answer.method).toBe('POST');
    expect(answer.headers.Authorization).toBe(`Bearer ${process.env.TELNYX_API_KEY}`);
    const body = JSON.parse(answer.body!);
    expect(body).toMatchObject({ stream_track: 'inbound_track', stream_bidirectional_mode: 'rtp', stream_bidirectional_codec: 'PCMU' });
    expect(body.stream_url).toMatch(/^wss:\/\/digby\.example\.test\/api\/crossmodel\/telephony\/media\/telnyx\?token=/);
    const state = JSON.parse(Buffer.from(body.client_state, 'base64').toString('utf8'));
    expect(state).toMatchObject({ m: 'agent', c: mockDb.telephonyCall[0].id });
  });
});

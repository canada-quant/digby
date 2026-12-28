/**
 * SUP-7 — the signed-in telephony routes over real HTTP: Account → Phone,
 * an agent's Phone settings, Admin → Phone. The real router, zod schemas,
 * controller and service run; prisma is the in-memory fake; the provider is
 * a recording fake (no network).
 *
 * Pins:
 *  - NO NEW REQUIRED ENV: with no provider configured GET /telephony/me says
 *    `state: 'off'` (the UI explains it) and nothing else breaks;
 *  - AIR-GAP: GET /telephony/me says `state: 'airgap'` (the UI hides Phone)
 *    and every other route answers 404;
 *  - KIDS: 403 on every route;
 *  - VERIFY: a code is texted (from the person's own line), stored hashed
 *    (never the code), the log keeps "(verification code)" not the code; a
 *    wrong code counts, the right one verifies; a number verified on another
 *    account is refused; blocked numbers are refused;
 *  - AGENT PHONE: owner-only (another account's agent is a 404); settings
 *    validate numbers; the activity carries the transcript cards;
 *  - ADMIN: provider status never includes a secret; a number must exist in
 *    the provider account; assignment refuses a child's agent and a second
 *    number per agent; caps and the country allowlist save; the log is
 *    metadata only (masked numbers, no bodies, no transcripts); non-admins 403.
 */

import type { TelDb } from './telephony.testkit';

let mockDb: TelDb;
jest.mock('../../../config/database', () => {
  const { makeTelPrisma } = jest.requireActual('./telephony.testkit');
  return { __esModule: true, default: makeTelPrisma(() => mockDb) };
});
jest.mock('../../../utils/logger', () => ({ __esModule: true, default: { info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() } }));
jest.mock('../../../middleware/auth', () => ({
  rejectChild: (req: any, res: any, next: any) =>
    req.user?.isChild ? res.status(403).json({ error: 'This feature is not available on a child account.', code: 'CHILD_ACCOUNT_FORBIDDEN' }) : next(),
}));
jest.mock('../view/view-mode', () => ({ isAdminViewer: (u: any) => String(u?.role || '').toUpperCase() === 'ADMIN' }));

import express, { NextFunction, Request, Response } from 'express';
import { Server } from 'http';
import { AddressInfo } from 'net';
import { ZodError } from 'zod';
import { AppError } from '../../../middleware/app-error';
import { __setTelephonyProviderForTests } from './providers';
import router from './telephony.routes';
import { hashCode } from './telephony.service';
import { ADMIN, AGENT, ALICE, ALICE_PHONE, BOB, FRIEND, KID, KID_AGENT, NUM_AGENT_ID, NUM_LINE_ID, fakeProvider, seedTelDb, twilioEnv, type FakeProvider } from './telephony.testkit';

const ROLES: Record<string, { role: string; isChild?: boolean }> = { [ALICE]: { role: 'USER' }, [BOB]: { role: 'USER' }, [KID]: { role: 'USER', isChild: true }, [ADMIN]: { role: 'ADMIN' } };
const saved = { ...process.env };
let server: Server;
let base: string;
let provider: FakeProvider;

function buildApp() {
  const app = express();
  app.use(express.json());
  app.use((req: any, res, next) => {
    const id = req.header('x-test-user');
    if (!id) return res.status(401).json({ error: 'Unauthorized' });
    const r = ROLES[id] ?? { role: 'USER' };
    req.user = { id, userId: id, email: `${id}@x.test`, role: r.role, isChild: !!r.isChild };
    next();
  });
  app.use('/api/digby', router);
  app.use((err: any, _req: Request, res: Response, _next: NextFunction) => {
    if (err instanceof AppError) return res.status(err.statusCode).json({ error: err.message });
    if (err instanceof ZodError) return res.status(400).json({ error: 'Validation error', details: err.issues });
    console.error(err);
    return res.status(500).json({ error: 'Internal' });
  });
  return app;
}

async function call(method: string, path: string, user: string | null, body?: unknown) {
  const res = await fetch(`${base}/api/digby${path}`, {
    method,
    headers: { 'content-type': 'application/json', ...(user ? { 'x-test-user': user } : {}) },
    ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
  });
  const text = await res.text();
  return { status: res.status, json: text ? JSON.parse(text) : null };
}

beforeAll(async () => {
  server = buildApp().listen(0, '127.0.0.1');
  await new Promise<void>((r) => server.on('listening', r));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});
afterAll(async () => {
  await new Promise((r) => server.close(r));
  process.env = saved;
  __setTelephonyProviderForTests(undefined);
});
beforeEach(() => {
  process.env = { ...saved, ...twilioEnv() };
  delete process.env.DIGBY_AIRGAP;
  mockDb = seedTelDb();
  provider = fakeProvider();
  __setTelephonyProviderForTests(provider);
});

describe('availability', () => {
  it('no provider → state off, nothing breaks (no new required env)', async () => {
    delete process.env.TELEPHONY_PROVIDER;
    __setTelephonyProviderForTests(null);
    const r = await call('GET', '/telephony/me', ALICE);
    expect(r.status).toBe(200);
    expect(r.json.data).toMatchObject({ state: 'off', available: false });
  });

  it('air-gap → GET /telephony/me says airgap; every other route 404', async () => {
    process.env.DIGBY_AIRGAP = '1';
    const me = await call('GET', '/telephony/me', ALICE);
    expect(me.json.data).toMatchObject({ state: 'airgap', available: false, line: null });
    for (const [m, p, b] of [
      ['POST', '/telephony/me/phone/verify', { phone: '+14165550123' }], ['GET', '/telephony/me/activity'], ['GET', `/named-agents/${AGENT}/phone`],
      ['GET', '/telephony/admin'], ['POST', '/telephony/admin/numbers', { e164: '+15145550177' }],
    ] as Array<[string, string, unknown?]>) {
      expect({ p, status: (await call(m, p, m.startsWith('G') && p.includes('admin') ? ADMIN : ALICE, b)).status }).toEqual({ p, status: 404 });
    }
  });

  it('a child account is refused on every route', async () => {
    for (const [m, p] of [['GET', '/telephony/me'], ['POST', '/telephony/me/phone/verify'], ['GET', `/named-agents/${KID_AGENT}/phone`], ['GET', '/telephony/admin']]) {
      expect((await call(m, p, KID, m === 'POST' ? { phone: '+14165550199' } : undefined)).status).toBe(403);
    }
  });

  it('GET /telephony/me: the verified phone, the person\'s own line and the month\'s usage', async () => {
    const r = await call('GET', '/telephony/me', ALICE);
    expect(r.json.data).toMatchObject({ state: 'ready', available: true, providerLabel: 'Twilio', verifiedPhone: '+1 416 555 0123', line: { number: '+1 514 555 0111' }, usage: { minutes: 0, sms: 0, minutesCap: 300, smsCap: 500 } });
  });
});

describe('verify your phone', () => {
  it('texts a code from the person\'s own line; stores it hashed; the right code verifies', async () => {
    const r = await call('POST', '/telephony/me/phone/verify', BOB, { phone: '(438) 555-0177' });
    expect(r.status).toBe(200);
    // Bob has no line: the instance's first number sends it.
    expect(provider.sent).toHaveLength(1);
    expect(provider.sent[0].to).toBe('+14385550177');
    const code = /code is (\d{6})/.exec(provider.sent[0].text)![1];
    const pending = mockDb.telephonyPhoneVerification.find((v) => v.userId === BOB)!;
    expect(pending.codeHash).toBe(hashCode(BOB, code));
    expect(JSON.stringify(mockDb.telephonyPhoneVerification)).not.toContain(code);
    expect(mockDb.telephonyMessage.at(-1)).toMatchObject({ body: '(verification code)', senderKind: 'system' });
    expect((await call('POST', '/telephony/me/phone/confirm', BOB, { code: code === '000000' ? '111111' : '000000' })).status).toBe(400);
    const ok = await call('POST', '/telephony/me/phone/confirm', BOB, { code });
    expect(ok.json.data).toEqual({ verifiedPhone: '+1 438 555 0177' });
    expect(mockDb.telephonyVerifiedPhone.find((v) => v.userId === BOB)!.e164).toBe('+14385550177');
  });

  it('refuses a number verified on another account, a blocked number, and too many wrong codes', async () => {
    expect((await call('POST', '/telephony/me/phone/verify', BOB, { phone: ALICE_PHONE })).status).toBe(409);
    expect((await call('POST', '/telephony/me/phone/verify', BOB, { phone: '911' })).status).toBe(400);
    expect((await call('POST', '/telephony/me/phone/verify', BOB, { phone: '+14385550177' })).status).toBe(200);
    for (let i = 0; i < 4; i++) await call('POST', '/telephony/me/phone/confirm', BOB, { code: String(100000 + i) });
    const locked = await call('POST', '/telephony/me/phone/confirm', BOB, { code: '123123' });
    expect([400, 429]).toContain(locked.status);
    expect((await call('POST', '/telephony/me/phone/confirm', BOB, { code: '123124' })).status).toBe(429);
  });

  it('removes the verified phone', async () => {
    expect((await call('DELETE', '/telephony/me/phone', ALICE)).json.data).toEqual({ verifiedPhone: null });
    expect(mockDb.telephonyVerifiedPhone.filter((v) => v.userId === ALICE)).toEqual([]);
  });
});

describe('an agent\'s Phone settings', () => {
  it('owner-only: another account\'s agent is a 404', async () => {
    expect((await call('GET', `/named-agents/${AGENT}/phone`, BOB)).status).toBe(404);
    expect((await call('PUT', `/named-agents/${AGENT}/phone`, BOB, { greeting: 'x' })).status).toBe(404);
  });

  it('reads the number, settings and activity (transcript cards); saves validated settings', async () => {
    mockDb.telephonyCall.push({ id: 'call-1', numberId: NUM_AGENT_ID, direction: 'inbound', ownerId: ALICE, agentId: AGENT, remoteE164: FRIEND, callerKind: 'allowed', status: 'completed', mode: 'agent', durationSec: 61, turns: 2, costEstimateMicros: 28_000, createdAt: new Date() });
    mockDb.telephonyTranscriptLine.push({ id: 'l1', callId: 'call-1', seq: 0, speaker: 'system', text: 'Hello, you\'ve reached Ana, an AI assistant.', spokenAt: new Date() });
    const r = await call('GET', `/named-agents/${AGENT}/phone`, ALICE);
    expect(r.json.data).toMatchObject({ number: { number: '+1 514 555 0100', label: 'Shop line' }, settings: { allowedTexters: [FRIEND], unknownSenderPolicy: 'ignore', voicemailEnabled: true } });
    expect(r.json.data.activity[0]).toMatchObject({ kind: 'call', durationSec: 61, transcript: [{ speaker: 'system' }] });
    const bad = await call('PUT', `/named-agents/${AGENT}/phone`, ALICE, { allowedCallers: ['not a number'] });
    expect(bad.status).toBe(400);
    const ok = await call('PUT', `/named-agents/${AGENT}/phone`, ALICE, { allowedCallers: ['(604) 555-0188', '+1 604 555 0188'], greeting: 'Thanks for calling the shop.', unknownSenderPolicy: 'inbox', allowOwnerMemory: true });
    expect(ok.json.data.settings).toMatchObject({ allowedCallers: [FRIEND], greeting: 'Thanks for calling the shop.', unknownSenderPolicy: 'inbox', allowOwnerMemory: true });
    expect(mockDb.activity.at(-1)).toMatchObject({ action: 'agent.phone_settings', resource: 'named_agents' });
  });
});

describe('Admin → Phone', () => {
  it('non-admins are refused', async () => {
    expect((await call('GET', '/telephony/admin', ALICE)).status).toBe(403);
    expect((await call('PUT', '/telephony/admin/settings', ALICE, { userMonthlySms: 1 })).status).toBe(403);
  });

  it('provider status never carries a secret', async () => {
    const r = await call('GET', '/telephony/admin', ADMIN);
    expect(r.json.data).toMatchObject({ state: 'ready', providerLabel: 'Twilio', webhooks: { messaging: 'https://digby.example.test/api/digby/telephony/webhooks/twilio/sms' } });
    const raw = JSON.stringify(r.json);
    expect(raw).not.toContain(process.env.TWILIO_AUTH_TOKEN!);
    expect(raw).not.toContain(process.env.TWILIO_ACCOUNT_SID!);
    expect(r.json.data.numbers.map((n: any) => n.e164)).toEqual(['+15145550100', '+15145550111', '+15145550122']);
  });

  it('registers a number only when it exists in the provider account; assigns, refusing a child\'s agent and a second number per agent', async () => {
    provider.exists = (e) => e === '+15145550177';
    expect((await call('POST', '/telephony/admin/numbers', ADMIN, { e164: '+15145550188' })).status).toBe(422);
    const created = await call('POST', '/telephony/admin/numbers', ADMIN, { e164: '(514) 555-0177', label: 'Front desk' });
    expect(created.status).toBe(201);
    const id = created.json.data.id;
    expect((await call('POST', '/telephony/admin/numbers', ADMIN, { e164: '+15145550177' })).status).toBe(409);
    expect((await call('PATCH', `/telephony/admin/numbers/${id}`, ADMIN, { assign: { kind: 'agent', agentId: KID_AGENT } })).status).toBe(403);
    expect((await call('PATCH', `/telephony/admin/numbers/${id}`, ADMIN, { assign: { kind: 'agent', agentId: AGENT } })).status).toBe(409);
    const toBob = await call('PATCH', `/telephony/admin/numbers/${id}`, ADMIN, { assign: { kind: 'user', email: 'bob@other.test' } });
    expect(toBob.json.data.assignment).toEqual({ kind: 'user', userId: BOB, email: 'bob@other.test' });
    expect((await call('PATCH', `/telephony/admin/numbers/${NUM_LINE_ID}`, ADMIN, { assign: { kind: 'user', email: 'bob@other.test' } })).status).toBe(409);
    expect((await call('PATCH', `/telephony/admin/numbers/${id}`, ADMIN, { assign: null })).json.data.assignment).toBeNull();
    expect((await call('DELETE', `/telephony/admin/numbers/${id}`, ADMIN)).json.data).toEqual({ removed: true });
  });

  it('saves caps, country allowlist, and DB-backed ownerVoiceTools opt-in', async () => {
    const r = await call('PUT', '/telephony/admin/settings', ADMIN, { userMonthlyMinutes: 60, userMonthlySms: 100, orgMonthlyMinutes: 1000, countryAllowlist: ['+44', '33'], ownerVoiceTools: 'calendar_notes' });
    expect(r.json.data).toMatchObject({ userMonthlyMinutes: 60, userMonthlySms: 100, orgMonthlyMinutes: 1000, orgMonthlySms: null, countryAllowlist: ['44', '33'], ownerVoiceTools: 'calendar_notes' });
    expect((await call('GET', '/telephony/admin', ADMIN)).json.data.settings.ownerVoiceTools).toBe('calendar_notes');
    expect((await call('PUT', '/telephony/admin/settings', ADMIN, { ownerVoiceTools: 'off' })).json.data.ownerVoiceTools).toBe('off');
    expect((await call('PUT', '/telephony/admin/settings', ADMIN, { ownerVoiceTools: 'all' })).status).toBe(400);
    expect((await call('PUT', '/telephony/admin/settings', ADMIN, { countryAllowlist: ['UK'] })).status).toBe(400);
  });

  it('the log is metadata only: masked numbers, no bodies, no transcripts', async () => {
    mockDb.telephonyMessage.push({ id: 't1', direction: 'inbound', ownerId: ALICE, remoteE164: FRIEND, status: 'queued', body: 'my secret plans', segments: 1, createdAt: new Date() });
    mockDb.telephonyCall.push({ id: 'c1', direction: 'inbound', ownerId: ALICE, remoteE164: FRIEND, callerKind: 'allowed', status: 'completed', mode: 'agent', durationSec: 30, turns: 1, createdAt: new Date() });
    mockDb.telephonyTranscriptLine.push({ id: 'l1', callId: 'c1', seq: 0, speaker: 'caller', text: 'the alarm code is 4242', spokenAt: new Date() });
    const texts = await call('GET', '/telephony/admin/log?kind=texts', ADMIN);
    const calls = await call('GET', '/telephony/admin/log?kind=calls', ADMIN);
    expect(texts.json.data.items[0]).toMatchObject({ remote: '+1 •••-•••-0188', status: 'queued', segments: 1 });
    expect(calls.json.data.items[0]).toMatchObject({ remote: '+1 •••-•••-0188', durationSec: 30 });
    const raw = JSON.stringify([texts.json, calls.json]);
    expect(raw).not.toContain('secret plans');
    expect(raw).not.toContain('4242');
    expect(raw).not.toContain('6045550188');
  });
});

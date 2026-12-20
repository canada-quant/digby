/**
 * SUP-7 — configuration, caps, retention and the cron.
 *
 * Pins:
 *  - OFF BY DEFAULT: no TELEPHONY_PROVIDER → state off (no new required env);
 *    the provider name is the switch (no *_DISABLED name to register);
 *  - credentials from the env OR a mounted secret file (<NAME>_FILE), never
 *    the database; missing ones are named (names only, never values);
 *  - AIR-GAP (DIGBY_AIRGAP=1) refuses telephony whatever else is set;
 *  - calls need a public https origin (voiceReady);
 *  - CAPS: the month's minutes / texts per person and per organisation;
 *    an incoming call over the minutes cap is declined (with the disclosure);
 *    cost estimates follow the admin's price override;
 *  - RETENTION clears transcripts, call opening texts and text bodies older
 *    than TELEPHONY_TRANSCRIPT_RETENTION_DAYS (0 keeps them); metadata stays;
 *  - the cron is 'off' without a provider and still runs retention.
 */

import type { TelDb } from './telephony.testkit';

let mockDb: TelDb;
jest.mock('../../../config/database', () => {
  const { makeTelPrisma } = jest.requireActual('./telephony.testkit');
  return { __esModule: true, default: makeTelPrisma(() => mockDb) };
});
jest.mock('../../../utils/logger', () => ({ __esModule: true, default: { info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() } }));

import { mkdtempSync, rmSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { secretFromEnv, telephonyConfig, transcriptRetentionDays } from './telephony-config';
import { __setTelephonyProviderForTests } from './providers';
import { __setTelephonyCounterStoreForTests, memoryCounterStore } from './rate';
import { __setTelephonyOpsForTests } from './telephony-ops';
import { __resetTelephonyCronForTests, runTelephonyCronOnce } from './telephony.cron';
import { callCostMicros, checkCaps, loadSettings, runRetentionOnce, smsSegments } from './telephony.service';
import { handleIncomingCall } from './voice-calls';
import { AGENT_NUMBER, ALICE, ALICE_PHONE, fakeOps, fakeProvider, seedTelDb, twilioEnv } from './telephony.testkit';

const saved = { ...process.env };
beforeEach(() => {
  process.env = { ...saved, ...twilioEnv() };
  delete process.env.DIGBY_AIRGAP;
  mockDb = seedTelDb();
});
afterAll(() => {
  process.env = saved;
  __setTelephonyProviderForTests(undefined);
  __setTelephonyOpsForTests(null);
  __setTelephonyCounterStoreForTests(null);
});

describe('configuration', () => {
  it('off by default; the provider name is the switch', () => {
    expect(telephonyConfig({})).toMatchObject({ state: 'off', enabled: false, provider: null, missing: [] });
    expect(telephonyConfig({ TELEPHONY_PROVIDER: 'carrier-pigeon' })).toMatchObject({ state: 'misconfigured', enabled: false });
  });

  it('names what is missing (never a value)', () => {
    expect(telephonyConfig({ TELEPHONY_PROVIDER: 'twilio' }).missing).toEqual(['TWILIO_ACCOUNT_SID', 'TWILIO_AUTH_TOKEN']);
    expect(telephonyConfig({ TELEPHONY_PROVIDER: 'telnyx' }).missing).toEqual(['TELNYX_API_KEY', 'TELNYX_PUBLIC_KEY']);
  });

  it('reads a credential from a mounted secret file (<NAME>_FILE)', () => {
    const dir = mkdtempSync(join(tmpdir(), 'tel-'));
    try {
      const file = join(dir, 'auth');
      writeFileSync(file, `${['mounted', 'value'].join('-')}\n`);
      expect(secretFromEnv('TWILIO_AUTH_TOKEN', { TWILIO_AUTH_TOKEN_FILE: file })).toBe('mounted-value');
      expect(secretFromEnv('TWILIO_AUTH_TOKEN', { TWILIO_AUTH_TOKEN_FILE: join(dir, 'missing') })).toBe('');
      const env = { ...twilioEnv(), TWILIO_AUTH_TOKEN: '', TWILIO_AUTH_TOKEN_FILE: file };
      expect(telephonyConfig(env)).toMatchObject({ state: 'ready', enabled: true });
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('air-gap refuses telephony whatever else is set', () => {
    expect(telephonyConfig({ ...twilioEnv(), DIGBY_AIRGAP: '1' })).toMatchObject({ state: 'airgap', enabled: false, provider: null });
  });

  it('calls need a public https origin', () => {
    expect(telephonyConfig(twilioEnv()).voiceReady).toBe(true);
    expect(telephonyConfig({ ...twilioEnv(), TELEPHONY_PUBLIC_URL: 'http://10.0.0.5:8080' }).voiceReady).toBe(false);
    expect(telephonyConfig({ ...twilioEnv(), TELEPHONY_PUBLIC_URL: '', SELFHOST_PUBLIC_URL: 'https://digby.acme.ca/' }).publicBaseUrl).toBe('https://digby.acme.ca');
  });

  it('transcript retention: default 90 days, 0 keeps, nonsense falls back', () => {
    expect(transcriptRetentionDays({})).toBe(90);
    expect(transcriptRetentionDays({ TELEPHONY_TRANSCRIPT_RETENTION_DAYS: '0' })).toBe(0);
    expect(transcriptRetentionDays({ TELEPHONY_TRANSCRIPT_RETENTION_DAYS: 'forever' })).toBe(90);
  });
});

describe('caps and costs', () => {
  const now = new Date('2026-11-18T19:00:00Z');

  it('the month\'s minutes and texts per person and per organisation', async () => {
    mockDb.telephonySettings.push({ id: 'instance', userMonthlyMinutes: 10, userMonthlySms: 2, orgMonthlyMinutes: 15, orgMonthlySms: null, countryAllowlist: [] });
    mockDb.membership.push({ id: 'm', userId: ALICE, organizationId: 'org-1', isDefault: true });
    mockDb.telephonyCall.push({ id: 'c-old', ownerId: ALICE, orgId: 'org-1', durationSec: 3_000, createdAt: new Date('2026-10-30T12:00:00Z') });
    mockDb.telephonyCall.push({ id: 'c1', ownerId: ALICE, orgId: 'org-1', durationSec: 9 * 60, createdAt: new Date('2026-11-02T12:00:00Z') });
    mockDb.telephonyCall.push({ id: 'c2', ownerId: 'someone', orgId: 'org-1', durationSec: 5 * 60, createdAt: new Date('2026-11-03T12:00:00Z') });
    expect(await checkCaps(ALICE, { minutes: 1 }, now)).toEqual({ ok: true, reached: null, remainingMinutes: 1, remainingSms: 2 });
    expect((await checkCaps(ALICE, { minutes: 2 }, now)).reached).toBe('user');
    mockDb.telephonySettings[0].userMonthlyMinutes = 100;
    expect(await checkCaps(ALICE, { minutes: 2 }, now)).toMatchObject({ ok: false, reached: 'org' });
    mockDb.telephonyMessage.push({ id: 's1', ownerId: ALICE, direction: 'outbound', status: 'sent', createdAt: now }, { id: 's2', ownerId: ALICE, direction: 'outbound', status: 'delivered', createdAt: now });
    expect((await checkCaps(ALICE, { sms: 1 }, now)).reached).toBe('user');
  });

  it('an incoming call over the minutes cap is declined — with the disclosure', async () => {
    mockDb.telephonySettings.push({ id: 'instance', userMonthlyMinutes: 0, userMonthlySms: 500, orgMonthlyMinutes: null, orgMonthlySms: null, countryAllowlist: [] });
    const provider = fakeProvider();
    __setTelephonyProviderForTests(provider);
    __setTelephonyOpsForTests(fakeOps(() => mockDb).ops);
    __setTelephonyCounterStoreForTests(memoryCounterStore());
    await handleIncomingCall({ kind: 'incoming', providerCallId: 'CAx', from: ALICE_PHONE, to: AGENT_NUMBER, direction: 'inbound', eventId: 'e' }, provider);
    expect(provider.responded[0].plan).toMatchObject({ mode: 'decline', sayText: expect.stringMatching(/an AI assistant\. This call is transcribed\. This line has used its calling time/) });
    expect(mockDb.telephonyCall[0]).toMatchObject({ mode: 'declined', endReason: 'over_cap' });
  });

  it('cost estimates follow the provider list price or the admin override; segments are estimated', async () => {
    const s = await loadSettings();
    expect(callCostMicros(61, s)).toBe(2 * 14_000);
    mockDb.telephonySettings.push({ id: 'instance', userMonthlyMinutes: 300, userMonthlySms: 500, orgMonthlyMinutes: null, orgMonthlySms: null, countryAllowlist: [], pricePerMinuteMicros: 9_000, pricePerSmsMicros: null });
    const o = await loadSettings();
    expect(o).toMatchObject({ pricePerMinuteMicros: 9_000, pricePerSmsMicros: 8_300, pricesOverridden: true });
    expect(smsSegments('a'.repeat(160))).toBe(1);
    expect(smsSegments('a'.repeat(161))).toBe(2);
    expect(smsSegments('é'.repeat(100))).toBe(1);
    expect(smsSegments('🙂'.repeat(40))).toBe(2);
  });
});

describe('retention and the cron', () => {
  const now = new Date('2026-11-18T19:00:00Z');
  const old = new Date('2026-07-01T00:00:00Z');

  beforeEach(() => {
    mockDb.telephonyCall.push({ id: 'old', ownerId: ALICE, openingText: 'approved message', transcriptPurgedAt: null, createdAt: old }, { id: 'new', ownerId: ALICE, openingText: 'x', transcriptPurgedAt: null, createdAt: now });
    mockDb.telephonyTranscriptLine.push({ id: 'l1', callId: 'old', seq: 0, speaker: 'caller', text: 'old words', spokenAt: old }, { id: 'l2', callId: 'new', seq: 0, speaker: 'caller', text: 'new words', spokenAt: now });
    mockDb.telephonyMessage.push({ id: 'm-old', ownerId: ALICE, body: 'old text', bodyPurgedAt: null, createdAt: old }, { id: 'm-new', ownerId: ALICE, body: 'new text', bodyPurgedAt: null, createdAt: now });
  });

  it('clears old transcripts, opening texts and bodies; keeps the rows', async () => {
    expect(await runRetentionOnce(90, now)).toEqual({ lines: 1, bodies: 1 });
    expect(mockDb.telephonyTranscriptLine.map((l) => l.id)).toEqual(['l2']);
    expect(mockDb.telephonyCall.find((c) => c.id === 'old')).toMatchObject({ openingText: null, transcriptPurgedAt: now });
    expect(mockDb.telephonyMessage.find((m) => m.id === 'm-old')).toMatchObject({ body: null, bodyPurgedAt: now });
    expect(mockDb.telephonyMessage.find((m) => m.id === 'm-new')!.body).toBe('new text');
    expect(await runRetentionOnce(0, now)).toEqual({ lines: 0, bodies: 0 });
  });

  it('the cron is off without a provider and still runs retention', async () => {
    delete process.env.TELEPHONY_PROVIDER;
    __resetTelephonyCronForTests();
    const r = await runTelephonyCronOnce(now);
    expect(r).toMatch(/^off; retention: 1 line\(s\), 1 text\(s\)$/);
  });
});

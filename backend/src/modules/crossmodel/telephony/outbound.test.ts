/**
 * SUP-7 — OUTBOUND calls and texts only through SUP-1 (outbound.ts).
 *
 * Pins:
 *  - the categories: phone_call and sms_send exist, default ASK, are not on
 *    the never-auto-approvable list (an owner may write Allow), and the tools
 *    map to them (send_sms, sms_reply → sms_send; place_phone_call →
 *    phone_call); plain-language rules about texts and calls reach them;
 *  - a run's send_sms STAGES A CARD by default; nothing is sent; the card says
 *    exactly what executes;
 *  - Allow (the REAL SUP-1 resolver, an owner rule on their own turn) still
 *    asks for a FIRST contact; after a successful earlier text it sends;
 *    an unattended run keeps the built-in Ask even with an Allow rule;
 *  - ALWAYS refused, before any rule: emergency / N11 / premium / short
 *    numbers, Digby's own numbers, several recipients, non-NANP without the
 *    admin allowlist, an opted-out number, quiet hours, the caps, a child
 *    account, telephony off or air-gapped;
 *  - Hand off returns the text and an sms: link, nothing sent;
 *  - a confirmed card executes the STAGED args after re-running every hard
 *    check (a card confirmed at night is refused);
 *  - place_phone_call: staged; on confirm a call record with the approved
 *    opening text and a wss media URL with a call token; refused without a
 *    public https URL.
 */

import type { TelDb } from './telephony.testkit';

let mockDb: TelDb;
jest.mock('../../../config/database', () => {
  const { makeTelPrisma } = jest.requireActual('./telephony.testkit');
  return { __esModule: true, default: makeTelPrisma(() => mockDb) };
});
jest.mock('../../../utils/logger', () => ({ __esModule: true, default: { info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() } }));

import { ACTION_CATEGORIES, NEVER_AUTO_APPROVABLE_CATEGORIES, categorizeTool, categoryDef } from '../action-rules/action-categories';
import { __setActionGateDepsForTests } from '../action-rules/action-gate';
import { describeAction, matchCustomRule, parseCustomRule } from '../action-rules/custom-rules';
import { checkOutbound, executeConfirmedTelephonyTool, runOutboundTool } from './outbound';
import { __setTelephonyProviderForTests } from './providers';
import { __setTelephonyOpsForTests, ops as liveOps } from './telephony-ops';
import {
  AGENT, AGENT_NUMBER, ALICE, ALICE_LINE, ALICE_PHONE, FRIEND, HOME, KID, KID_AGENT, STRANGER, WEEKDAY_AFTERNOON, WEEKDAY_NIGHT,
  fakeOps, fakeProvider, seedTelDb, twilioEnv, type FakeProvider, type OpsLog,
} from './telephony.testkit';

const saved = { ...process.env };
let provider: FakeProvider;
let log: OpsLog;
const run = { ownerId: ALICE, chatId: HOME, agentId: AGENT, userTurnAt: new Date(WEEKDAY_AFTERNOON.getTime() - 1000), machineTriggered: false };
const env = (o: string) => JSON.parse(o);

beforeEach(() => {
  process.env = { ...saved, ...twilioEnv() };
  delete process.env.DIGBY_AIRGAP;
  mockDb = seedTelDb();
  provider = fakeProvider();
  __setTelephonyProviderForTests(provider);
  const f = fakeOps(() => mockDb);
  log = f.log;
  __setTelephonyOpsForTests(f.ops);
});
afterAll(() => {
  process.env = saved;
  __setTelephonyProviderForTests(undefined);
  __setTelephonyOpsForTests(null);
  __setActionGateDepsForTests(null);
});

describe('the SUP-1 categories', () => {
  it('phone_call and sms_send: default ask, every decision offered, not never-auto-approvable', () => {
    for (const id of ['phone_call', 'sms_send'] as const) {
      const def = categoryDef(id);
      expect(def.builtin).toBe('ask');
      expect(def.decisions).toEqual(['allow', 'ask', 'handoff']);
      expect(NEVER_AUTO_APPROVABLE_CATEGORIES.has(id)).toBe(false);
      expect(def.builtinNote).toMatch(/never auto-approved/i);
    }
    expect(ACTION_CATEGORIES.map((c) => c.id)).toEqual(expect.arrayContaining(['phone_call', 'sms_send']));
    expect(categorizeTool('send_sms')).toBe('sms_send');
    expect(categorizeTool('sms_reply')).toBe('sms_send');
    expect(categorizeTool('place_phone_call')).toBe('phone_call');
  });

  it('plain-language rules about texts and calls reach them (and only tighten)', () => {
    const a = describeAction('send_sms', { to: '+15145550123', text: 'hi' })!;
    expect(a).toMatchObject({ category: 'sms_send', targets: ['+15145550123'], text: 'hi' });
    expect(matchCustomRule(parseCustomRule('Always ask before texting anyone'), a)).toBe('yes');
    const c = describeAction('place_phone_call', { to: '+15145550123', message: 'hello' })!;
    expect(matchCustomRule(parseCustomRule('check with me before any phone call'), c)).toBe('yes');
  });
});

describe('send_sms — the gate', () => {
  it('stages a card by default; nothing is sent', async () => {
    const out = env(await runOutboundTool('sms', { to: '(416) 555-0199', text: 'Your order is ready.' }, run, WEEKDAY_AFTERNOON));
    expect(out).toMatchObject({ needsConfirmation: true });
    expect(provider.sent).toEqual([]);
    expect(log.staged).toHaveLength(1);
    expect(log.staged[0]).toMatchObject({ tool: 'send_sms', args: { to: '+14165550199', text: 'Your order is ready.', agentId: AGENT } });
    expect(log.staged[0].summary).toBe('Text +1 416 555 0199 from Ana\'s Digby number +1 514 555 0100: "Your order is ready."');
  });

  it('an owner Allow rule (the real resolver) still asks for a first contact, then sends once the number was contacted', async () => {
    const f = fakeOps(() => mockDb);
    __setTelephonyOpsForTests({ ...f.ops, evaluate: realEvaluate() });
    __setActionGateDepsForTests({
      loadRules: async () => ({ isChild: false, rules: [{ id: 'r1', scope: 'category', match: 'sms_send', decision: 'allow' }] }),
      loadAgentRules: async () => null,
      loadPolicy: async () => ({}),
      isGhost: async () => false,
    });
    const first = env(await runOutboundTool('sms', { to: '+14165550199', text: 'Hi again' }, run, WEEKDAY_AFTERNOON));
    expect(first.needsConfirmation).toBe(true);
    expect(f.log.staged[0].triggeredBy).toMatch(/never auto-approves a first text/);
    expect(provider.sent).toEqual([]);
    // A successful earlier text to that number → the Allow rule applies.
    mockDb.telephonyMessage.push({ id: 'm-prev', direction: 'outbound', ownerId: ALICE, remoteE164: '+14165550199', status: 'delivered', createdAt: new Date(WEEKDAY_AFTERNOON.getTime() - 86_400_000) });
    const second = env(await runOutboundTool('sms', { to: '+14165550199', text: 'Hi again' }, run, WEEKDAY_AFTERNOON));
    expect(second).toMatchObject({ ok: true, sent: true });
    expect(provider.sent).toEqual([{ from: AGENT_NUMBER, to: '+14165550199', text: 'Hi again' }]);
    // An unattended run keeps the built-in Ask, Allow rule or not.
    const machine = env(await runOutboundTool('sms', { to: '+14165550199', text: 'Scheduled hello' }, { ...run, userTurnAt: undefined, machineTriggered: true }, WEEKDAY_AFTERNOON));
    expect(machine.needsConfirmation).toBe(true);
    expect(f.log.staged.at(-1)!.machine).toBe(true);
    expect(provider.sent).toHaveLength(1);
    __setActionGateDepsForTests(null);
  });

  it.each([
    ['911', 'blocked'], ['9-1-1', 'blocked'], ['112', 'blocked'], ['211', 'blocked'], ['611', 'blocked'], ['1-900-555-0123', 'blocked'], ['+1 976 555 0123', 'blocked'],
    ['55555', 'blocked'], ['not a number', 'invalid'], ['+15145550123, +14165550123', 'several'], [AGENT_NUMBER, 'own_number'], [ALICE_LINE, 'own_number'],
    ['+44 20 7946 0958', 'country'],
  ])('refuses %s (%s) before any rule — nothing staged, nothing sent', async (to, code) => {
    const out = env(await runOutboundTool('sms', { to, text: 'hello' }, run, WEEKDAY_AFTERNOON));
    expect(out).toMatchObject({ ok: false, refused: code });
    expect(log.staged).toEqual([]);
    expect(provider.sent).toEqual([]);
  });

  it('another country code works once an admin allowlists it', async () => {
    mockDb.telephonySettings.push({ id: 'instance', userMonthlyMinutes: 300, userMonthlySms: 500, orgMonthlyMinutes: null, orgMonthlySms: null, countryAllowlist: ['44'] });
    const out = env(await runOutboundTool('sms', { to: '+44 20 7946 0958', text: 'hello' }, run, WEEKDAY_AFTERNOON));
    expect(out.needsConfirmation).toBe(true);
  });

  it('quiet hours: nothing goes out at 23:30 (the recipient\'s time)', async () => {
    const out = env(await runOutboundTool('sms', { to: '+14165550199', text: 'late' }, run, WEEKDAY_NIGHT));
    expect(out).toMatchObject({ ok: false, refused: 'quiet_hours' });
    expect(out.message).toMatch(/9:00 and 21:30 on weekdays and 10:00 and 18:00 on weekends/);
    expect(log.staged).toEqual([]);
  });

  it('an opted-out number, a child account, telephony off and air-gap are refused', async () => {
    mockDb.telephonyOptOut.push({ e164: '+14165550199', keyword: 'STOP', source: 'keyword' });
    expect(env(await runOutboundTool('sms', { to: '+14165550199', text: 'x' }, run, WEEKDAY_AFTERNOON)).refused).toBe('opted_out');
    expect(env(await runOutboundTool('sms', { to: '+14165550188', text: 'x' }, { ...run, ownerId: KID, agentId: KID_AGENT }, WEEKDAY_AFTERNOON)).refused).toBe('child');
    process.env.DIGBY_AIRGAP = '1';
    expect(env(await runOutboundTool('sms', { to: '+14165550188', text: 'x' }, run, WEEKDAY_AFTERNOON)).refused).toBe('off');
    delete process.env.DIGBY_AIRGAP;
    delete process.env.TELEPHONY_PROVIDER;
    expect(env(await runOutboundTool('sms', { to: '+14165550188', text: 'x' }, run, WEEKDAY_AFTERNOON)).refused).toBe('off');
    expect(log.staged).toEqual([]);
  });

  it('the monthly caps (person, then organisation) refuse', async () => {
    mockDb.telephonySettings.push({ id: 'instance', userMonthlyMinutes: 300, userMonthlySms: 1, orgMonthlyMinutes: null, orgMonthlySms: null, countryAllowlist: [] });
    mockDb.telephonyMessage.push({ id: 'm1', direction: 'outbound', ownerId: ALICE, orgId: 'org-1', remoteE164: FRIEND, status: 'sent', createdAt: WEEKDAY_AFTERNOON });
    const user = env(await runOutboundTool('sms', { to: '+14165550199', text: 'x' }, run, WEEKDAY_AFTERNOON));
    expect(user).toMatchObject({ refused: 'cap' });
    expect(user.message).toMatch(/You have used this month's phone texts/);
    mockDb.telephonySettings[0].userMonthlySms = 100;
    mockDb.telephonySettings[0].orgMonthlySms = 1;
    mockDb.membership.push({ id: 'mem', userId: ALICE, organizationId: 'org-1', isDefault: true });
    const org = env(await runOutboundTool('sms', { to: '+14165550199', text: 'x' }, run, WEEKDAY_AFTERNOON));
    expect(org.message).toMatch(/Your organisation has used/);
  });

  it('hand off: the text and an sms: link, nothing sent', async () => {
    const f = fakeOps(() => mockDb, { evaluate: async () => ({ decision: 'handoff', source: 'user_rule', notes: [], findings: [], category: 'sms_send', action: null, triggeredBy: 'Your rule: Text messages → Hand off' }) as any });
    __setTelephonyOpsForTests(f.ops);
    const out = env(await runOutboundTool('sms', { to: '+14165550199', text: 'See you at 5' }, run, WEEKDAY_AFTERNOON));
    expect(out).toMatchObject({ handoff: true, links: { sms: 'sms:+14165550199?body=See%20you%20at%205' } });
    expect(provider.sent).toEqual([]);
  });

  it('a confirmed card executes the staged args after the hard checks — and is refused at night', async () => {
    const ok = env(await executeConfirmedTelephonyTool(ALICE, 'send_sms', { to: '+14165550199', text: 'Confirmed text', agentId: AGENT }, HOME, 'cf_1', WEEKDAY_AFTERNOON));
    expect(ok).toMatchObject({ ok: true, sent: true });
    expect(mockDb.telephonyMessage.find((m) => m.direction === 'outbound')).toMatchObject({ status: 'sent', confirmationId: 'cf_1', remoteE164: '+14165550199', agentId: AGENT, segments: 1 });
    const night = env(await executeConfirmedTelephonyTool(ALICE, 'send_sms', { to: '+14165550199', text: 'Confirmed text', agentId: AGENT }, HOME, 'cf_2', WEEKDAY_NIGHT));
    expect(night).toMatchObject({ ok: false, refused: 'quiet_hours' });
    // The staged args are what runs — a blocked number smuggled into a card is refused too.
    const blocked = env(await executeConfirmedTelephonyTool(ALICE, 'send_sms', { to: '911', text: 'x', agentId: AGENT }, HOME, 'cf_3', WEEKDAY_AFTERNOON));
    expect(blocked.refused).toBe('blocked');
    expect(provider.sent).toHaveLength(1);
  });
});

describe('place_phone_call', () => {
  it('stages a card; on confirm a call record with the approved opening and a wss media URL', async () => {
    const staged = env(await runOutboundTool('call', { to: '+14165550199', message: 'Your table for four is booked for 7 pm.' }, run, WEEKDAY_AFTERNOON));
    expect(staged.needsConfirmation).toBe(true);
    expect(log.staged[0].summary).toMatch(/^Call \+1 416 555 0199 from Ana's Digby number .* It opens: "I'm an AI assistant and this call is transcribed"/);
    expect(provider.calls).toEqual([]);
    const out = env(await executeConfirmedTelephonyTool(ALICE, 'place_phone_call', log.staged[0].args, HOME, 'cf_1', WEEKDAY_AFTERNOON));
    expect(out).toMatchObject({ ok: true, calling: true });
    expect(provider.calls).toHaveLength(1);
    expect(provider.calls[0].mediaUrl).toBe('wss://digby.example.test/api/crossmodel/telephony/media/twilio');
    expect(provider.calls[0].callToken).toMatch(/^[0-9a-f-]{36}\.\d+\.[A-Za-z0-9_-]{32}$/);
    expect(mockDb.telephonyCall[0]).toMatchObject({ direction: 'outbound', callerKind: 'recipient', openingText: 'Your table for four is booked for 7 pm.', chatId: HOME });
  });

  it('is refused without a public https URL (Media Streams are wss only)', async () => {
    process.env.TELEPHONY_PUBLIC_URL = 'http://192.168.1.5:8080';
    delete process.env.SELFHOST_PUBLIC_URL;
    delete process.env.FRONTEND_URL;
    const out = env(await runOutboundTool('call', { to: '+14165550199', message: 'hi' }, run, WEEKDAY_AFTERNOON));
    expect(out.refused).toBe('voice_not_ready');
  });

  it('checkOutbound never reaches a provider for an emergency number', async () => {
    expect(await checkOutbound({ kind: 'call', ownerId: ALICE, chatId: HOME, agentId: AGENT, to: '+1 911', text: 'help', now: WEEKDAY_AFTERNOON })).toMatchObject({ ok: false, code: 'blocked' });
    expect(provider.calls).toEqual([]);
    void ALICE_PHONE; void STRANGER;
  });
});

/** The real SUP-1 evaluate (action-gate.ts, with the rule loaders injected above). */
function realEvaluate() {
  __setTelephonyOpsForTests(null);
  return liveOps().evaluate;
}

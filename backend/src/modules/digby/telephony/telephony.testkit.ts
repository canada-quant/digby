/**
 * SUP-7 test fixture — an in-memory Prisma stand-in for the telephony code,
 * a recording fake provider adapter, and fake cross-module seams.
 *
 * WHERE clauses are evaluated by the SUP-2 testkit's `matches` (equals, in,
 * not, comparisons, startsWith, compound unique selectors, OR / AND / NOT),
 * so tenancy and routing tests run against the REAL queries. Adds upsert,
 * aggregate(_sum), `{ increment }`, P2002 on every unique key the schema
 * declares, and the transcript cascade.
 *
 * No network: the fake adapter records every send / call / command and never
 * dials anything.
 */

import { matches, type FakeDb as AgentFakeDb } from '../named-agents/named-agents.testkit';
import type { CallEvent, CallPlan, MediaCodec, TelephonyProviderAdapter, VerifyResult, WebhookReply } from './providers/types';
import { twilioMedia } from './providers/twilio';
import type { TelephonyOps } from './telephony-ops';

export type Row = Record<string, any>;

export interface TelDb {
  user: Row[];
  namedAgent: Row[];
  namedAgentMemory: Row[];
  crossModelChat: Row[];
  crossModelMessage: Row[];
  membership: Row[];
  activity: Row[];
  telephonyNumber: Row[];
  telephonyLineSettings: Row[];
  telephonyVerifiedPhone: Row[];
  telephonyPhoneVerification: Row[];
  telephonyOptOut: Row[];
  telephonyCall: Row[];
  telephonyTranscriptLine: Row[];
  telephonyMessage: Row[];
  telephonyThread: Row[];
  telephonySettings: Row[];
  systemSetting: Row[];
}

export function emptyTelDb(): TelDb {
  return {
    user: [], namedAgent: [], namedAgentMemory: [], crossModelChat: [], crossModelMessage: [], membership: [], activity: [],
    telephonyNumber: [], telephonyLineSettings: [], telephonyVerifiedPhone: [], telephonyPhoneVerification: [], telephonyOptOut: [],
    telephonyCall: [], telephonyTranscriptLine: [], telephonyMessage: [], telephonyThread: [], telephonySettings: [], systemSetting: [],
  };
}

const UNIQUE: Partial<Record<keyof TelDb, string[][]>> = {
  telephonyNumber: [['e164'], ['assignedAgentId']],
  telephonyLineSettings: [['lineKey']],
  telephonyVerifiedPhone: [['userId'], ['e164']],
  telephonyPhoneVerification: [['userId']],
  telephonyOptOut: [['e164']],
  telephonyCall: [['providerCallId']],
  telephonyMessage: [['providerMessageId']],
  telephonyThread: [['lineKey', 'remoteE164', 'kind']],
  telephonySettings: [['id']],
  telephonyTranscriptLine: [['callId', 'seq']],
  systemSetting: [['key']],
};

const PK: Partial<Record<keyof TelDb, string>> = {
  telephonyLineSettings: 'lineKey', telephonyVerifiedPhone: 'userId', telephonyPhoneVerification: 'userId', telephonyOptOut: 'e164', telephonySettings: 'id', systemSetting: 'key',
};

const DEFAULTS: Partial<Record<keyof TelDb, () => Row>> = {
  telephonyNumber: () => ({ providerNumberId: null, label: '', assignedKind: null, assignedAgentId: null, assignedUserId: null, assignedById: null, assignedAt: null }),
  telephonyLineSettings: () => ({ agentId: null, allowedCallers: [], allowedTexters: [], greeting: '', voicemailEnabled: true, unknownSenderPolicy: 'ignore', allowConnectors: false, allowOwnerMemory: false }),
  telephonyPhoneVerification: () => ({ attempts: 0, sends: 1 }),
  telephonyOptOut: () => ({ source: 'keyword', numberId: null }),
  telephonyCall: () => ({
    numberId: null, providerCallId: null, agentId: null, orgId: null, chatId: null, status: 'ringing', mode: 'agent', endReason: null, turns: 0, durationSec: 0,
    costEstimateMicros: 0, confirmationId: null, openingText: null, voicemailState: null, voicemailRef: null, voicemailAttempts: 0, answeredAt: null, endedAt: null, transcriptPurgedAt: null,
  }),
  telephonyMessage: () => ({
    numberId: null, providerMessageId: null, ownerId: null, agentId: null, orgId: null, chatId: null, senderKind: null, body: null, segments: 1, costEstimateMicros: 0,
    keyword: null, confirmationId: null, replyToId: null, error: null, bodyPurgedAt: null,
  }),
  telephonySettings: () => ({ userMonthlyMinutes: 300, userMonthlySms: 500, orgMonthlyMinutes: null, orgMonthlySms: null, countryAllowlist: [], pricePerMinuteMicros: null, pricePerSmsMicros: null, updatedById: null }),
  namedAgent: () => ({ status: 'active', archivedAt: null, homeChatId: null, emoji: null, instructions: '', readsUserMemory: false, toolGroups: null }),
  crossModelChat: () => ({ namedAgentId: null, archivedAt: null, ghostMode: false, titlePinned: false }),
};

let seq = 0;
export const tid = (prefix = 'a') => {
  seq += 1;
  const p = (prefix.charCodeAt(0) % 16).toString(16).repeat(8);
  return `${p}-0000-4000-8000-${seq.toString(16).padStart(12, '0')}`;
};

const prismaError = (code: string) => Object.assign(new Error(`prisma ${code}`), { code });

function project(row: Row, select: any): Row {
  if (!select) {
    const out: Row = {};
    for (const [k, v] of Object.entries(row)) out[k] = Array.isArray(v) ? [...v] : v;
    return out;
  }
  const out: Row = {};
  for (const [k, sel] of Object.entries(select)) if (sel) out[k] = Array.isArray(row[k]) ? [...row[k]] : row[k];
  return out;
}

function sortRows(rows: Row[], orderBy: any): Row[] {
  const keys: Array<[string, 'asc' | 'desc']> = (Array.isArray(orderBy) ? orderBy : orderBy ? [orderBy] : []).flatMap((o: any) => Object.entries(o) as Array<[string, 'asc' | 'desc']>);
  if (!keys.length) return rows;
  const v = (x: any) => (x instanceof Date ? x.getTime() : x);
  return [...rows].sort((a, b) => {
    for (const [k, dir] of keys) {
      const av = v(a[k]);
      const bv = v(b[k]);
      if (av === bv) continue;
      const c = av < bv ? -1 : 1;
      return dir === 'desc' ? -c : c;
    }
    return 0;
  });
}

function applyData(row: Row, data: Row): void {
  for (const [k, val] of Object.entries(data)) {
    if (val === undefined) continue;
    if (val && typeof val === 'object' && !Array.isArray(val) && !(val instanceof Date) && 'increment' in val) row[k] = (row[k] ?? 0) + (val as any).increment;
    else row[k] = Array.isArray(val) ? [...val] : val;
  }
}

function violates(db: TelDb, model: keyof TelDb, data: Row, self?: Row): boolean {
  for (const keys of UNIQUE[model] ?? []) {
    if (keys.some((k) => data[k] === null || data[k] === undefined)) continue;
    if ((db[model] as Row[]).some((r) => r !== self && keys.every((k) => r[k] === data[k]))) return true;
  }
  return false;
}

const m = (db: TelDb, model: string, row: Row, where: any) => matches(db as unknown as AgentFakeDb, model, row, where);

export function makeTelPrisma(getDb: () => TelDb) {
  const model = (name: keyof TelDb) => {
    const rows = () => getDb()[name] as Row[];
    const create = (data: Row) => {
      const db = getDb();
      const now = new Date(Date.now() + (seq += 1));
      const row: Row = { ...(PK[name] ? {} : { id: data.id ?? tid(String(name)) }), createdAt: now, updatedAt: now, ...(DEFAULTS[name]?.() ?? {}) };
      applyData(row, data);
      if (violates(db, name, row)) throw prismaError('P2002');
      rows().push(row);
      return row;
    };
    return {
      findMany: async (args: any = {}) => {
        const db = getDb();
        let r = rows().filter((x) => m(db, name, x, args.where));
        r = sortRows(r, args.orderBy);
        if (args.take !== undefined) r = r.slice(0, args.take);
        return r.map((x) => project(x, args.select));
      },
      findFirst: async (args: any = {}) => {
        const db = getDb();
        const r = sortRows(rows().filter((x) => m(db, name, x, args.where)), args.orderBy)[0];
        return r ? project(r, args.select) : null;
      },
      findUnique: async (args: any = {}) => {
        const db = getDb();
        const r = rows().find((x) => m(db, name, x, args.where));
        return r ? project(r, args.select) : null;
      },
      count: async (args: any = {}) => rows().filter((x) => m(getDb(), name, x, args.where)).length,
      aggregate: async (args: any = {}) => {
        const hit = rows().filter((x) => m(getDb(), name, x, args.where));
        const _sum: Row = {};
        for (const k of Object.keys(args._sum ?? {})) _sum[k] = hit.reduce((s, r) => s + (Number(r[k]) || 0), 0);
        return { _sum };
      },
      create: async (args: any) => project(create(args.data), args.select),
      update: async (args: any) => {
        const db = getDb();
        const r = rows().find((x) => m(db, name, x, args.where));
        if (!r) throw prismaError('P2025');
        applyData(r, args.data);
        r.updatedAt = new Date(Date.now() + (seq += 1));
        return project(r, args.select);
      },
      updateMany: async (args: any) => {
        const db = getDb();
        const hit = rows().filter((x) => m(db, name, x, args.where));
        for (const r of hit) { applyData(r, args.data); r.updatedAt = new Date(Date.now() + (seq += 1)); }
        return { count: hit.length };
      },
      upsert: async (args: any) => {
        const db = getDb();
        const r = rows().find((x) => m(db, name, x, args.where));
        if (r) { applyData(r, args.update); return project(r, args.select); }
        return project(create(args.create), args.select);
      },
      deleteMany: async (args: any = {}) => {
        const db = getDb();
        const gone = rows().filter((x) => m(db, name, x, args.where));
        (db as any)[name] = rows().filter((x) => !gone.includes(x));
        if (name === 'telephonyCall') {
          const ids = new Set(gone.map((g) => g.id));
          db.telephonyTranscriptLine = db.telephonyTranscriptLine.filter((l) => !ids.has(l.callId));
        }
        return { count: gone.length };
      },
    };
  };
  const client: any = {};
  for (const name of Object.keys(emptyTelDb()) as Array<keyof TelDb>) client[name] = model(name);
  client.$transaction = async (fn: any) => (typeof fn === 'function' ? fn(client) : Promise.all(fn));
  return client;
}

// ── Seed ─────────────────────────────────────────────────────────────────────

export const ALICE = 'a11ce000-0000-4000-8000-000000000001';
export const BOB = 'b0b00000-0000-4000-8000-000000000002';
export const KID = 'c1d00000-0000-4000-8000-000000000006';
export const ADMIN = 'ad300000-0000-4000-8000-000000000008';
export const AGENT = 'a9e00000-0000-4000-8000-0000000000a1';
export const HOME = 'c4a70000-0000-4000-8000-0000000000c1';
export const KID_AGENT = 'a9e00000-0000-4000-8000-0000000000a2';
export const AGENT_NUMBER = '+15145550100';
export const ALICE_LINE = '+15145550111';
export const KID_NUMBER = '+15145550122';
export const ALICE_PHONE = '+14165550123';
export const FRIEND = '+16045550188';
export const STRANGER = '+12125550199';
export const NUM_AGENT_ID = 'aaaa0000-0000-4000-8000-00000000aa01';
export const NUM_LINE_ID = 'aaaa0000-0000-4000-8000-00000000aa02';
export const NUM_KID_ID = 'aaaa0000-0000-4000-8000-00000000aa03';

/** Alice (verified phone, an agent with a number + her own line), Bob, a kid with a stray number, an admin. */
export function seedTelDb(opts: { allowFriend?: boolean; unknownPolicy?: 'ignore' | 'inbox' } = {}): TelDb {
  const db = emptyTelDb();
  db.user.push(
    { id: ALICE, email: 'alice@acme.test', firstName: 'Alice', name: 'Alice Moreau', role: 'USER', isChild: false, isActive: true, deletedAt: null },
    { id: BOB, email: 'bob@other.test', firstName: 'Bob', name: 'Bob Ng', role: 'USER', isChild: false, isActive: true, deletedAt: null },
    { id: KID, email: 'kid@acme.test', firstName: 'Kit', name: 'Kit', role: 'USER', isChild: true, isActive: true, deletedAt: null },
    { id: ADMIN, email: 'admin@acme.test', firstName: 'Ada', name: 'Ada', role: 'ADMIN', isChild: false, isActive: true, deletedAt: null },
  );
  db.namedAgent.push(
    { id: AGENT, ownerId: ALICE, name: 'Ana', emoji: '📞', status: 'active', archivedAt: null, homeChatId: HOME, instructions: 'Answer questions about the shop hours.', readsUserMemory: false, toolGroups: null },
    { id: KID_AGENT, ownerId: KID, name: 'Kiddo', emoji: null, status: 'active', archivedAt: null, homeChatId: null, instructions: '', readsUserMemory: false, toolGroups: null },
  );
  db.crossModelChat.push({ id: HOME, userId: ALICE, namedAgentId: AGENT, ghostMode: false, archivedAt: null, title: 'Ana' });
  db.telephonyNumber.push(
    { id: NUM_AGENT_ID, e164: AGENT_NUMBER, provider: 'twilio', providerNumberId: 'PN1', label: 'Shop line', assignedKind: 'agent', assignedAgentId: AGENT, assignedUserId: ALICE, createdAt: new Date(1), updatedAt: new Date(1) },
    { id: NUM_LINE_ID, e164: ALICE_LINE, provider: 'twilio', providerNumberId: 'PN2', label: '', assignedKind: 'user', assignedAgentId: null, assignedUserId: ALICE, createdAt: new Date(2), updatedAt: new Date(2) },
    { id: NUM_KID_ID, e164: KID_NUMBER, provider: 'twilio', providerNumberId: 'PN3', label: '', assignedKind: 'agent', assignedAgentId: KID_AGENT, assignedUserId: KID, createdAt: new Date(3), updatedAt: new Date(3) },
  );
  db.telephonyVerifiedPhone.push({ userId: ALICE, e164: ALICE_PHONE, verifiedAt: new Date(4) });
  db.telephonyLineSettings.push({
    lineKey: `agent:${AGENT}`, ownerId: ALICE, agentId: AGENT, allowedCallers: opts.allowFriend === false ? [] : [FRIEND], allowedTexters: opts.allowFriend === false ? [] : [FRIEND],
    greeting: '', voicemailEnabled: true, unknownSenderPolicy: opts.unknownPolicy ?? 'ignore', allowConnectors: false, allowOwnerMemory: false,
  });
  return db;
}

// ── Fake provider ────────────────────────────────────────────────────────────

export interface FakeProvider extends TelephonyProviderAdapter {
  sent: Array<{ from: string; to: string; text: string }>;
  calls: Array<{ from: string; to: string; mediaUrl: string; callToken: string }>;
  responded: Array<{ event: CallEvent; plan: CallPlan }>;
  continued: Array<{ event: CallEvent; plan: CallPlan }>;
  hungUp: string[];
  redirected: string[];
  deletedRecordings: string[];
  lookups: string[];
  failSend?: boolean;
  exists?: (e164: string) => boolean;
}

export function fakeProvider(id: 'twilio' | 'telnyx' = 'twilio', media: MediaCodec = twilioMedia): FakeProvider {
  let n = 0;
  const ack: WebhookReply = { status: 200, contentType: 'text/xml', body: '<?xml version="1.0" encoding="UTF-8"?><Response/>' };
  const p: FakeProvider = {
    id, label: id === 'twilio' ? 'Twilio' : 'Telnyx',
    sent: [], calls: [], responded: [], continued: [], hungUp: [], redirected: [], deletedRecordings: [], lookups: [],
    verifyWebhook: (): VerifyResult => ({ ok: true, replayKey: `k${n++}` }),
    parseSms: () => null,
    parseSmsStatus: () => null,
    parseCallEvent: () => null,
    async respondToCall(event, plan) {
      p.responded.push({ event, plan });
      return { status: 200, contentType: 'text/xml', body: `<Response><!--${plan.mode}--></Response>` };
    },
    async continueCall(event, plan) { p.continued.push({ event, plan }); return ack; },
    ack: () => ack,
    async sendSms(input) {
      if (p.failSend) throw Object.assign(new Error('fail'), { status: 500 });
      p.sent.push({ from: input.from, to: input.to, text: input.text });
      return { providerMessageId: `SM${String(++n).padStart(32, '0')}` };
    },
    async placeCall(input) {
      p.calls.push({ from: input.from, to: input.to, mediaUrl: input.mediaUrl, callToken: input.callToken });
      return { providerCallId: `CA${String(++n).padStart(32, '0')}` };
    },
    async redirectToVoicemail(callId) { p.redirected.push(callId); },
    async hangup(callId) { p.hungUp.push(callId); },
    async lookupNumber(e164) { p.lookups.push(e164); return p.exists?.(e164) ?? true ? { exists: true, providerNumberId: 'PNnew' } : { exists: false }; },
    async fetchRecording() { return { audio: Buffer.from('RIFF0000WAVE'), mimeType: 'audio/wav' }; },
    async deleteRecording(ref) { p.deletedRecordings.push(ref.id); },
    media,
  };
  return p;
}

// ── Fake seams ───────────────────────────────────────────────────────────────

export interface OpsLog {
  chats: Array<{ ownerId: string; title: string; agentId: string | null; chatId: string }>;
  notes: Array<{ ownerId: string; chatId: string; content: string; kind: string }>;
  runs: Array<{ ownerId: string; chatId: string; content: string }>;
  inbox: Array<{ ownerId: string; chatId: string; question: string; context: string; options?: unknown }>;
  staged: Array<{ tool: string; args: any; summary: string; triggeredBy?: string; machine: boolean }>;
}

export function fakeOps(getDb: () => TelDb, over: Partial<TelephonyOps> = {}): { ops: Partial<TelephonyOps>; log: OpsLog } {
  const log: OpsLog = { chats: [], notes: [], runs: [], inbox: [], staged: [] };
  const ops: Partial<TelephonyOps> = {
    async createChat({ ownerId, title, agentId }) {
      const chatId = tid('c');
      getDb().crossModelChat.push({ id: chatId, userId: ownerId, namedAgentId: agentId, ghostMode: false, archivedAt: null, title });
      log.chats.push({ ownerId, title, agentId, chatId });
      return chatId;
    },
    async chatUsable(chatId, ownerId) {
      const c = getDb().crossModelChat.find((x) => x.id === chatId && x.userId === ownerId);
      return !!c && !c.archivedAt && !c.ghostMode;
    },
    async postNote(input) { log.notes.push(input); return true; },
    async queueRun(input) { log.runs.push(input); return 'started'; },
    async flagInbox(input) { log.inbox.push(input); return { ok: true, id: `oq_${log.inbox.length}` }; },
    async evaluate(ctx, tool, args, builtin) {
      return { decision: builtin, source: 'builtin', notes: [], findings: [], category: tool === 'place_phone_call' ? 'phone_call' : 'sms_send', action: null } as any;
    },
    async stage(ctx, tool, args, summary, triggeredBy) {
      log.staged.push({ tool, args, summary, triggeredBy, machine: !ctx.userTurnAt || ctx.machineTriggered === true });
      return JSON.stringify({ ok: false, needsConfirmation: true, confirmationId: `cf_${log.staged.length}`, summary });
    },
    async consume() { return { ok: false, message: 'no' }; },
    async transcribe() { return 'hello'; },
    async synthesize() { return { audio: Buffer.alloc(0), mimeType: 'audio/wav' }; },
    async model() { return '{"say":"Hi.","pass_to_owner":null,"end_call":false}'; },
    async ownerTimeZone() { return 'America/Toronto'; },
    async ownerLocale() { return 'en-CA'; },
    async agentMemory() { return []; },
    async spendCapOk() { return true; },
    ...over,
  };
  return { ops, log };
}

/** A Wednesday, 14:00 in Toronto (inside the weekday window everywhere in Canada). */
export const WEEKDAY_AFTERNOON = new Date('2026-11-18T19:00:00Z');
/** A Wednesday, 23:30 in Toronto (outside the window). */
export const WEEKDAY_NIGHT = new Date('2026-11-19T04:30:00Z');

/** Env for an enabled Twilio instance (fake credentials built at runtime — nothing secret is committed). */
export function twilioEnv(): Record<string, string> {
  return {
    TELEPHONY_PROVIDER: 'twilio',
    TWILIO_ACCOUNT_SID: `AC${'0123456789abcdef'.repeat(2)}`,
    TWILIO_AUTH_TOKEN: ['test', 'token', 'not', 'real'].join('-'),
    TELEPHONY_PUBLIC_URL: 'https://digby.example.test',
  };
}

/**
 * SUP-7 telephony — the data layer: instance settings and caps, numbers and
 * their assignment, line settings, verified owner phones, opt-outs, threads,
 * call and message records, usage, and the admin / owner views.
 *
 * TENANCY. Every owner read is scoped by ownerId; an agent's line is only
 * reachable by the agent's owner (another account's agent is a 404). Admin
 * routes check isAdminViewer. KIDS: a Digby Kids account can never verify a
 * phone, be assigned a number or own a line — refused here, and refused again
 * at every inbound and outbound path (a stray row never runs).
 *
 * PRIVACY. Views carry metadata only where the spec says so (the admin log:
 * masked numbers, no bodies, no transcripts). Message bodies and transcripts
 * reach only the line's owner.
 */

import { createHash, randomInt } from 'crypto';
import prisma from '../../../config/database';
import { AppError } from '../../../middleware/app-error';
import { isAdminViewer } from '../view/view-mode';
import { DEFAULT_CAPS, DEFAULT_PRICES, TELEPHONY_LIMITS } from './telephony-limits';
import {
  PROVIDER_LABEL,
  TELEPHONY_OWNER_VOICE_TOOLS_SETTING,
  parseOwnerVoiceToolsMode,
  telephonyConfig,
  type OwnerVoiceToolsMode,
  type TelephonyProviderId,
} from './telephony-config';
import { formatPhone, maskPhoneForDisplay, normalizeCountryAllowlist, normalizeE164, normalizeNumberList } from './phone-numbers';

const db = prisma as any;

export interface Viewer {
  id: string;
  role?: string | null;
  email?: string | null;
  isChild?: boolean;
}

export const childRefused = () => new AppError(403, 'Phone calls and texts are not available on a child account.');
const notFound = (what = 'Not found') => new AppError(404, what);

/** Refuse when telephony is hidden (air-gap) — a 404, as if the feature did not exist. */
export function assertNotAirgapped(): void {
  if (telephonyConfig().state === 'airgap') throw notFound();
}

export async function assertAdultViewer(viewer: Viewer): Promise<void> {
  if (viewer.isChild) throw childRefused();
  const row = await db.user.findUnique({ where: { id: viewer.id }, select: { isChild: true, isActive: true, deletedAt: true } });
  if (!row || row.isActive === false || row.deletedAt) throw new AppError(401, 'Not signed in');
  if (row.isChild) throw childRefused();
}

export function assertAdmin(viewer: Viewer): void {
  if (viewer.isChild || !isAdminViewer(viewer as any)) throw new AppError(403, 'Only an admin can change phone settings for this Digby.');
}

// ── Instance settings ────────────────────────────────────────────────────────

export interface TelephonySettingsView {
  userMonthlyMinutes: number;
  userMonthlySms: number;
  orgMonthlyMinutes: number | null;
  orgMonthlySms: number | null;
  countryAllowlist: string[];
  pricePerMinuteMicros: number;
  pricePerSmsMicros: number;
  pricesOverridden: boolean;
  ownerVoiceTools: OwnerVoiceToolsMode;
}

/** Instance-level admin opt-in for owner phone calendar/notes lookups (default 'off'). Never throws. */
export async function loadOwnerVoiceToolsSetting(): Promise<OwnerVoiceToolsMode> {
  try {
    const row = await db.systemSetting.findUnique({ where: { key: TELEPHONY_OWNER_VOICE_TOOLS_SETTING } });
    return parseOwnerVoiceToolsMode(row?.value);
  } catch {
    return 'off';
  }
}

export async function loadSettings(): Promise<TelephonySettingsView> {
  const [row, ownerVoiceTools] = await Promise.all([
    db.telephonySettings.findUnique({ where: { id: 'instance' } }).catch(() => null),
    loadOwnerVoiceToolsSetting(),
  ]);
  const provider = (telephonyConfig().provider ?? 'twilio') as TelephonyProviderId;
  const prices = DEFAULT_PRICES[provider];
  return {
    userMonthlyMinutes: row?.userMonthlyMinutes ?? DEFAULT_CAPS.userMonthlyMinutes,
    userMonthlySms: row?.userMonthlySms ?? DEFAULT_CAPS.userMonthlySms,
    orgMonthlyMinutes: row?.orgMonthlyMinutes ?? null,
    orgMonthlySms: row?.orgMonthlySms ?? null,
    countryAllowlist: normalizeCountryAllowlist(row?.countryAllowlist ?? []),
    pricePerMinuteMicros: row?.pricePerMinuteMicros ?? prices.perMinuteMicros,
    pricePerSmsMicros: row?.pricePerSmsMicros ?? prices.perSmsMicros,
    pricesOverridden: row?.pricePerMinuteMicros != null || row?.pricePerSmsMicros != null,
    ownerVoiceTools,
  };
}

export interface SettingsUpdate {
  userMonthlyMinutes?: number;
  userMonthlySms?: number;
  orgMonthlyMinutes?: number | null;
  orgMonthlySms?: number | null;
  countryAllowlist?: string[];
  pricePerMinuteMicros?: number | null;
  pricePerSmsMicros?: number | null;
  ownerVoiceTools?: OwnerVoiceToolsMode;
}

export async function updateSettings(viewer: Viewer, body: SettingsUpdate): Promise<TelephonySettingsView> {
  assertNotAirgapped();
  assertAdmin(viewer);
  const data: Record<string, unknown> = { updatedById: viewer.id };
  for (const k of ['userMonthlyMinutes', 'userMonthlySms', 'orgMonthlyMinutes', 'orgMonthlySms', 'pricePerMinuteMicros', 'pricePerSmsMicros'] as const) {
    if (body[k] !== undefined) data[k] = body[k];
  }
  if (body.countryAllowlist !== undefined) data.countryAllowlist = normalizeCountryAllowlist(body.countryAllowlist);
  await db.telephonySettings.upsert({ where: { id: 'instance' }, create: { id: 'instance', ...data }, update: data });
  if (body.ownerVoiceTools !== undefined) {
    const mode = parseOwnerVoiceToolsMode(body.ownerVoiceTools);
    await db.systemSetting.upsert({
      where: { key: TELEPHONY_OWNER_VOICE_TOOLS_SETTING },
      create: { key: TELEPHONY_OWNER_VOICE_TOOLS_SETTING, value: mode },
      update: { value: mode },
    });
  }
  return loadSettings();
}

// ── Lines ────────────────────────────────────────────────────────────────────

export interface LineSettings {
  allowedCallers: string[];
  allowedTexters: string[];
  greeting: string;
  voicemailEnabled: boolean;
  unknownSenderPolicy: 'ignore' | 'inbox';
  allowConnectors: boolean;
  allowOwnerMemory: boolean;
}

export const DEFAULT_LINE_SETTINGS: Readonly<LineSettings> = Object.freeze({
  allowedCallers: [], allowedTexters: [], greeting: '', voicemailEnabled: true, unknownSenderPolicy: 'ignore', allowConnectors: false, allowOwnerMemory: false,
});

export const agentLineKey = (agentId: string) => `agent:${agentId}`;
export const userLineKey = (userId: string) => `user:${userId}`;

function settingsFromRow(row: any): LineSettings {
  if (!row) return { ...DEFAULT_LINE_SETTINGS, allowedCallers: [], allowedTexters: [] };
  return {
    allowedCallers: Array.isArray(row.allowedCallers) ? row.allowedCallers.filter((x: unknown) => typeof x === 'string') : [],
    allowedTexters: Array.isArray(row.allowedTexters) ? row.allowedTexters.filter((x: unknown) => typeof x === 'string') : [],
    greeting: String(row.greeting ?? '').slice(0, TELEPHONY_LIMITS.greetingMax),
    voicemailEnabled: row.voicemailEnabled !== false,
    unknownSenderPolicy: row.unknownSenderPolicy === 'inbox' ? 'inbox' : 'ignore',
    allowConnectors: row.allowConnectors === true,
    allowOwnerMemory: row.allowOwnerMemory === true,
  };
}

export async function loadLineSettings(lineKey: string): Promise<LineSettings> {
  const row = await db.telephonyLineSettings.findUnique({ where: { lineKey } });
  return settingsFromRow(row);
}

export interface LineSettingsUpdate {
  allowedCallers?: string[];
  allowedTexters?: string[];
  greeting?: string;
  voicemailEnabled?: boolean;
  unknownSenderPolicy?: 'ignore' | 'inbox';
  allowConnectors?: boolean;
  allowOwnerMemory?: boolean;
}

export async function saveLineSettings(lineKey: string, ownerId: string, agentId: string | null, body: LineSettingsUpdate): Promise<LineSettings> {
  const data: Record<string, unknown> = {};
  for (const field of ['allowedCallers', 'allowedTexters'] as const) {
    if (body[field] === undefined) continue;
    const { numbers, invalid } = normalizeNumberList(body[field], TELEPHONY_LIMITS.allowListMax);
    if (invalid.length) throw new AppError(400, `Not a phone number: ${invalid.slice(0, 3).join(', ')}. Use the international form, such as +1 514 555 0123.`);
    data[field] = numbers;
  }
  if (body.greeting !== undefined) data.greeting = String(body.greeting).replace(/\s+/g, ' ').trim().slice(0, TELEPHONY_LIMITS.greetingMax);
  if (body.voicemailEnabled !== undefined) data.voicemailEnabled = body.voicemailEnabled === true;
  if (body.unknownSenderPolicy !== undefined) data.unknownSenderPolicy = body.unknownSenderPolicy === 'inbox' ? 'inbox' : 'ignore';
  if (body.allowConnectors !== undefined) data.allowConnectors = body.allowConnectors === true;
  if (body.allowOwnerMemory !== undefined) data.allowOwnerMemory = body.allowOwnerMemory === true;
  const row = await db.telephonyLineSettings.upsert({
    where: { lineKey },
    create: { lineKey, ownerId, agentId, ...data },
    update: data,
  });
  return settingsFromRow(row);
}

export interface ResolvedLine {
  number: { id: string; e164: string; provider: string; label: string };
  kind: 'agent' | 'user';
  lineKey: string;
  ownerId: string;
  owner: { id: string; email: string; firstName: string | null; name: string | null };
  agent: { id: string; name: string; emoji: string | null; homeChatId: string | null; status: string; instructions: string } | null;
  settings: LineSettings;
}

/**
 * The live line behind one of this instance's numbers: the number, its
 * assignment and its owner. null = unknown number (the webhook answers 404).
 * `{ line: null }` = a known number with no live line (unassigned, an archived
 * agent, an inactive or child owner) — nothing runs.
 */
export async function resolveLineByNumber(e164: string): Promise<{ line: ResolvedLine | null; numberId: string } | null> {
  const n = normalizeE164(e164);
  if (!n) return null;
  const num = await db.telephonyNumber.findUnique({ where: { e164: n } });
  if (!num) return null;
  return { line: await lineFromNumber(num), numberId: num.id };
}

async function lineFromNumber(num: any): Promise<ResolvedLine | null> {
  if (!num?.assignedKind || !num.assignedUserId) return null;
  const owner = await db.user.findUnique({ where: { id: num.assignedUserId }, select: { id: true, email: true, firstName: true, name: true, isChild: true, isActive: true, deletedAt: true } });
  if (!owner || owner.isChild || owner.isActive === false || owner.deletedAt) return null;
  let agent: ResolvedLine['agent'] = null;
  let lineKey: string;
  if (num.assignedKind === 'agent') {
    if (!num.assignedAgentId) return null;
    const a = await db.namedAgent.findFirst({
      where: { id: num.assignedAgentId, ownerId: owner.id, archivedAt: null },
      select: { id: true, name: true, emoji: true, homeChatId: true, status: true, instructions: true },
    });
    if (!a) return null;
    agent = { id: a.id, name: a.name, emoji: a.emoji ?? null, homeChatId: a.homeChatId ?? null, status: a.status ?? 'active', instructions: String(a.instructions ?? '') };
    lineKey = agentLineKey(a.id);
  } else {
    lineKey = userLineKey(owner.id);
  }
  return {
    number: { id: num.id, e164: num.e164, provider: num.provider, label: num.label ?? '' },
    kind: num.assignedKind === 'agent' ? 'agent' : 'user',
    lineKey,
    ownerId: owner.id,
    owner: { id: owner.id, email: owner.email, firstName: owner.firstName ?? null, name: owner.name ?? null },
    agent,
    settings: await loadLineSettings(lineKey),
  };
}

export async function lineForAgent(agentId: string, ownerId: string): Promise<ResolvedLine | null> {
  const num = await db.telephonyNumber.findFirst({ where: { assignedKind: 'agent', assignedAgentId: agentId, assignedUserId: ownerId } });
  return num ? lineFromNumber(num) : null;
}

export async function lineForUser(userId: string): Promise<ResolvedLine | null> {
  const num = await db.telephonyNumber.findFirst({ where: { assignedKind: 'user', assignedUserId: userId }, orderBy: { createdAt: 'asc' } });
  return num ? lineFromNumber(num) : null;
}

/** The line a run in `chatId` sends from: its agent's number, else the owner's own line. */
export async function lineForRun(userId: string, agentId: string | null): Promise<ResolvedLine | null> {
  if (agentId) {
    const l = await lineForAgent(agentId, userId);
    if (l) return l;
  }
  return lineForUser(userId);
}

/** Every one of the instance's numbers (for "is this our own number" checks). */
export async function isInstanceNumber(e164: string): Promise<boolean> {
  return (await db.telephonyNumber.count({ where: { e164 } })) > 0;
}

// ── Numbers (admin) ──────────────────────────────────────────────────────────

export interface NumberView {
  id: string;
  e164: string;
  display: string;
  provider: string;
  label: string;
  assignment: null | { kind: 'agent'; agentId: string; agentName: string; ownerEmail: string } | { kind: 'user'; userId: string; email: string };
  createdAt: string;
}

async function numberView(row: any): Promise<NumberView> {
  let assignment: NumberView['assignment'] = null;
  if (row.assignedKind && row.assignedUserId) {
    const owner = await db.user.findUnique({ where: { id: row.assignedUserId }, select: { email: true } });
    if (row.assignedKind === 'agent' && row.assignedAgentId) {
      const a = await db.namedAgent.findUnique({ where: { id: row.assignedAgentId }, select: { name: true } });
      assignment = { kind: 'agent', agentId: row.assignedAgentId, agentName: a?.name ?? '(deleted agent)', ownerEmail: owner?.email ?? '' };
    } else {
      assignment = { kind: 'user', userId: row.assignedUserId, email: owner?.email ?? '' };
    }
  }
  return { id: row.id, e164: row.e164, display: formatPhone(row.e164), provider: row.provider, label: row.label ?? '', assignment, createdAt: new Date(row.createdAt).toISOString() };
}

export async function listNumbers(): Promise<NumberView[]> {
  const rows = await db.telephonyNumber.findMany({ orderBy: { createdAt: 'asc' }, take: 500 });
  return Promise.all(rows.map(numberView));
}

/** Register a number that ALREADY EXISTS in the provider account (checked there); Digby never buys one. */
export async function registerNumber(
  viewer: Viewer,
  body: { e164: string; label?: string },
  lookup: (e164: string) => Promise<{ exists: boolean; providerNumberId?: string | null }>,
): Promise<NumberView> {
  assertNotAirgapped();
  assertAdmin(viewer);
  const cfg = telephonyConfig();
  if (!cfg.enabled || !cfg.provider) throw new AppError(503, 'No phone provider is set up on this Digby (TELEPHONY_PROVIDER).');
  const e164 = normalizeE164(body.e164);
  if (!e164) throw new AppError(400, 'Enter the number in international form, such as +1 514 555 0123.');
  if (await db.telephonyNumber.findUnique({ where: { e164 } })) throw new AppError(409, 'That number is already registered.');
  let found: { exists: boolean; providerNumberId?: string | null };
  try {
    found = await lookup(e164);
  } catch {
    throw new AppError(502, `${PROVIDER_LABEL[cfg.provider]} could not be reached to check the number. Try again.`);
  }
  if (!found.exists) throw new AppError(422, `That number is not in your ${PROVIDER_LABEL[cfg.provider]} account. Buy or port it there first, then add it here.`);
  const row = await db.telephonyNumber.create({
    data: { e164, provider: cfg.provider, providerNumberId: found.providerNumberId ?? null, label: String(body.label ?? '').trim().slice(0, TELEPHONY_LIMITS.labelMax) },
  });
  return numberView(row);
}

export type AssignInput = null | { kind: 'agent'; agentId: string } | { kind: 'user'; userId?: string; email?: string };

export async function updateNumber(viewer: Viewer, id: string, body: { label?: string; assign?: AssignInput }): Promise<NumberView> {
  assertNotAirgapped();
  assertAdmin(viewer);
  const row = await db.telephonyNumber.findUnique({ where: { id } });
  if (!row) throw notFound('Number not found');
  const data: Record<string, unknown> = {};
  if (body.label !== undefined) data.label = String(body.label).trim().slice(0, TELEPHONY_LIMITS.labelMax);
  if (body.assign !== undefined) {
    const a = body.assign;
    if (a === null) {
      Object.assign(data, { assignedKind: null, assignedAgentId: null, assignedUserId: null, assignedById: viewer.id, assignedAt: new Date() });
    } else if (a.kind === 'agent') {
      const agent = await db.namedAgent.findFirst({ where: { id: a.agentId, archivedAt: null }, select: { id: true, ownerId: true } });
      if (!agent) throw notFound('Agent not found');
      const owner = await db.user.findUnique({ where: { id: agent.ownerId }, select: { isChild: true, isActive: true, deletedAt: true } });
      if (!owner || owner.isChild) throw childRefused();
      if (owner.isActive === false || owner.deletedAt) throw new AppError(409, 'That agent\'s owner is not an active account.');
      const taken = await db.telephonyNumber.findFirst({ where: { assignedAgentId: agent.id, NOT: { id } } });
      if (taken) throw new AppError(409, 'That agent already has a number. Unassign it first.');
      Object.assign(data, { assignedKind: 'agent', assignedAgentId: agent.id, assignedUserId: agent.ownerId, assignedById: viewer.id, assignedAt: new Date() });
    } else {
      const where = a.userId ? { id: a.userId } : a.email ? { email: String(a.email).trim().toLowerCase() } : null;
      if (!where) throw new AppError(400, 'Say which person the number is for.');
      const user = await db.user.findFirst({ where, select: { id: true, isChild: true, isActive: true, deletedAt: true } });
      if (!user) throw notFound('No account with that email');
      if (user.isChild) throw childRefused();
      if (user.isActive === false || user.deletedAt) throw new AppError(409, 'That account is not active.');
      const taken = await db.telephonyNumber.findFirst({ where: { assignedKind: 'user', assignedUserId: user.id, NOT: { id } } });
      if (taken) throw new AppError(409, 'That person already has a Digby number. Unassign it first.');
      Object.assign(data, { assignedKind: 'user', assignedAgentId: null, assignedUserId: user.id, assignedById: viewer.id, assignedAt: new Date() });
    }
  }
  const updated = await db.telephonyNumber.update({ where: { id }, data });
  return numberView(updated);
}

export async function removeNumber(viewer: Viewer, id: string): Promise<{ removed: true }> {
  assertNotAirgapped();
  assertAdmin(viewer);
  const n = await db.telephonyNumber.deleteMany({ where: { id } });
  if (!n.count) throw notFound('Number not found');
  return { removed: true };
}

// ── Verified owner phones ────────────────────────────────────────────────────

export async function verifiedPhoneOf(userId: string): Promise<string | null> {
  const row = await db.telephonyVerifiedPhone.findUnique({ where: { userId } });
  return row?.e164 ?? null;
}

/** The person whose VERIFIED phone this is, or null. */
export async function ownerOfVerifiedPhone(e164: string): Promise<string | null> {
  const row = await db.telephonyVerifiedPhone.findUnique({ where: { e164 } });
  return row?.userId ?? null;
}

export function hashCode(userId: string, code: string): string {
  return createHash('sha256').update(`digby-phone-verify|${userId}|${code}`).digest('hex');
}

/** Create (or replace) a pending verification and return the plain code to text. Counts sends per hour. */
export async function beginVerification(userId: string, e164: string, now = new Date()): Promise<{ code: string } | { refused: 'taken' | 'too_many' }> {
  const owner = await db.telephonyVerifiedPhone.findUnique({ where: { e164 } });
  if (owner && owner.userId !== userId) return { refused: 'taken' };
  const prev = await db.telephonyPhoneVerification.findUnique({ where: { userId } });
  const withinHour = prev && now.getTime() - new Date(prev.createdAt).getTime() < 3_600_000;
  const sends = withinHour ? (prev.sends ?? 1) + 1 : 1;
  if (sends > TELEPHONY_LIMITS.verifyMaxSendsPerHour) return { refused: 'too_many' };
  const code = String(randomInt(0, 1_000_000)).padStart(6, '0');
  const data = { e164, codeHash: hashCode(userId, code), attempts: 0, sends, expiresAt: new Date(now.getTime() + TELEPHONY_LIMITS.verifyCodeTtlSec * 1000) };
  await db.telephonyPhoneVerification.upsert({
    where: { userId },
    create: { userId, ...data, createdAt: now },
    update: withinHour ? data : { ...data, createdAt: now },
  });
  return { code };
}

export async function confirmVerification(userId: string, code: string, now = new Date()): Promise<{ ok: true; e164: string } | { ok: false; reason: 'none' | 'expired' | 'wrong' | 'locked' | 'taken' }> {
  const row = await db.telephonyPhoneVerification.findUnique({ where: { userId } });
  if (!row) return { ok: false, reason: 'none' };
  if (new Date(row.expiresAt).getTime() < now.getTime()) return { ok: false, reason: 'expired' };
  if ((row.attempts ?? 0) >= TELEPHONY_LIMITS.verifyMaxAttempts) return { ok: false, reason: 'locked' };
  const clean = String(code ?? '').replace(/\D/g, '');
  const { safeEqual } = await import('./signatures');
  if (clean.length !== 6 || !safeEqual(hashCode(userId, clean), row.codeHash)) {
    await db.telephonyPhoneVerification.update({ where: { userId }, data: { attempts: { increment: 1 } } });
    return { ok: false, reason: (row.attempts ?? 0) + 1 >= TELEPHONY_LIMITS.verifyMaxAttempts ? 'locked' : 'wrong' };
  }
  const other = await db.telephonyVerifiedPhone.findUnique({ where: { e164: row.e164 } });
  if (other && other.userId !== userId) return { ok: false, reason: 'taken' };
  await db.telephonyVerifiedPhone.deleteMany({ where: { userId } });
  await db.telephonyVerifiedPhone.create({ data: { userId, e164: row.e164, verifiedAt: now } });
  await db.telephonyPhoneVerification.deleteMany({ where: { userId } });
  return { ok: true, e164: row.e164 };
}

export async function removeVerifiedPhone(userId: string): Promise<void> {
  await db.telephonyVerifiedPhone.deleteMany({ where: { userId } });
  await db.telephonyPhoneVerification.deleteMany({ where: { userId } });
}

// ── Opt-outs ─────────────────────────────────────────────────────────────────

export async function isOptedOut(e164: string): Promise<boolean> {
  return !!(await db.telephonyOptOut.findUnique({ where: { e164 } }));
}

export async function recordOptOut(e164: string, keyword: string, numberId: string | null): Promise<void> {
  await db.telephonyOptOut.upsert({ where: { e164 }, create: { e164, keyword, numberId, source: 'keyword' }, update: { keyword, numberId } });
}

export async function clearOptOut(e164: string): Promise<void> {
  await db.telephonyOptOut.deleteMany({ where: { e164 } });
}

// ── Usage and caps ───────────────────────────────────────────────────────────

export function monthStart(now = new Date()): Date {
  return new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), 1));
}

/** The person's default organisation (soft: null when none). */
export async function orgOf(userId: string): Promise<string | null> {
  try {
    const m = await db.membership.findFirst({ where: { userId, isDefault: true }, select: { organizationId: true } });
    return m?.organizationId ?? null;
  } catch {
    return null;
  }
}

export interface Usage { minutes: number; sms: number }

async function usageWhere(where: Record<string, unknown>, now: Date): Promise<Usage> {
  const since = monthStart(now);
  const calls = await db.telephonyCall.aggregate({ _sum: { durationSec: true }, where: { ...where, createdAt: { gte: since } } });
  const sms = await db.telephonyMessage.count({ where: { ...where, direction: 'outbound', status: { in: ['sent', 'delivered'] }, createdAt: { gte: since } } });
  return { minutes: Math.ceil(Number(calls?._sum?.durationSec ?? 0) / 60), sms };
}

export async function userUsage(userId: string, now = new Date()): Promise<Usage> {
  return usageWhere({ ownerId: userId }, now);
}

export async function orgUsage(orgId: string, now = new Date()): Promise<Usage> {
  return usageWhere({ orgId }, now);
}

export interface CapCheck {
  ok: boolean;
  /** 'user' | 'org' — which cap is reached. */
  reached: 'user' | 'org' | null;
  remainingMinutes: number;
  remainingSms: number;
}

/** Is there room for `want` more minutes / texts this month for this person (and their org)? Fails OPEN on a read error. */
export async function checkCaps(userId: string, want: { minutes?: number; sms?: number }, now = new Date()): Promise<CapCheck> {
  try {
    const s = await loadSettings();
    const u = await userUsage(userId, now);
    let remainingMinutes = s.userMonthlyMinutes - u.minutes;
    let remainingSms = s.userMonthlySms - u.sms;
    let reached: CapCheck['reached'] = null;
    if ((want.minutes ?? 0) > 0 && remainingMinutes < (want.minutes ?? 0)) reached = 'user';
    if ((want.sms ?? 0) > 0 && remainingSms < (want.sms ?? 0)) reached = 'user';
    const orgId = s.orgMonthlyMinutes != null || s.orgMonthlySms != null ? await orgOf(userId) : null;
    if (orgId) {
      const o = await orgUsage(orgId, now);
      if (s.orgMonthlyMinutes != null) {
        remainingMinutes = Math.min(remainingMinutes, s.orgMonthlyMinutes - o.minutes);
        if (!reached && (want.minutes ?? 0) > 0 && s.orgMonthlyMinutes - o.minutes < (want.minutes ?? 0)) reached = 'org';
      }
      if (s.orgMonthlySms != null) {
        remainingSms = Math.min(remainingSms, s.orgMonthlySms - o.sms);
        if (!reached && (want.sms ?? 0) > 0 && s.orgMonthlySms - o.sms < (want.sms ?? 0)) reached = 'org';
      }
    }
    return { ok: !reached, reached, remainingMinutes: Math.max(0, remainingMinutes), remainingSms: Math.max(0, remainingSms) };
  } catch {
    return { ok: true, reached: null, remainingMinutes: TELEPHONY_LIMITS.maxCallSeconds / 60, remainingSms: 1 };
  }
}

export function capRefusal(c: CapCheck, what: 'minutes' | 'texts'): string {
  return c.reached === 'org'
    ? `Your organisation has used this month's phone ${what}. An admin can raise the cap in Admin → Phone.`
    : `You have used this month's phone ${what}. An admin can raise the cap in Admin → Phone.`;
}

export function smsCostMicros(segments: number, s: TelephonySettingsView): number {
  return Math.max(1, segments) * s.pricePerSmsMicros;
}

export function callCostMicros(durationSec: number, s: TelephonySettingsView): number {
  return Math.ceil(Math.max(0, durationSec) / 60) * s.pricePerMinuteMicros;
}

/** GSM-7 vs UCS-2 segment count (an estimate; carriers concatenate long texts). */
export function smsSegments(text: string): number {
  const t = String(text ?? '');
  const gsm = /^[\x0a\x0d\x20-\x7e£¥èéùìòÇØøÅåΔ_ΦΓΛΩΠΨΣΘΞÆæßÉ¤¡ÄÖÑÜ§¿äöñüà€]*$/.test(t);
  const single = gsm ? 160 : 70;
  const multi = gsm ? 153 : 67;
  return t.length <= single ? 1 : Math.ceil(t.length / multi);
}

/** Has this owner ever successfully texted or called this number? (a first contact is never auto-approved) */
export async function everContacted(ownerId: string, e164: string): Promise<boolean> {
  const sms = await db.telephonyMessage.count({ where: { ownerId, remoteE164: e164, direction: 'outbound', status: { in: ['sent', 'delivered'] } } });
  if (sms > 0) return true;
  const calls = await db.telephonyCall.count({ where: { ownerId, remoteE164: e164, direction: 'outbound', status: { in: ['completed', 'in_progress'] } } });
  return calls > 0;
}

// ── Threads ──────────────────────────────────────────────────────────────────

export async function findThread(lineKey: string, remoteE164: string, kind: 'owner' | 'requester'): Promise<{ id: string; chatId: string } | null> {
  return db.telephonyThread.findUnique({ where: { lineKey_remoteE164_kind: { lineKey, remoteE164, kind } }, select: { id: true, chatId: true } });
}

export async function saveThread(input: { lineKey: string; remoteE164: string; kind: 'owner' | 'requester'; ownerId: string; agentId: string | null; chatId: string }): Promise<void> {
  await db.telephonyThread.upsert({
    where: { lineKey_remoteE164_kind: { lineKey: input.lineKey, remoteE164: input.remoteE164, kind: input.kind } },
    create: { ...input, lastAt: new Date() },
    update: { chatId: input.chatId, lastAt: new Date() },
  });
}

/** The requester thread a chat is (null = not a phone requester chat). Throws on a read error (callers fail closed). */
export async function requesterThreadForChat(chatId: string): Promise<{ lineKey: string; remoteE164: string; ownerId: string; agentId: string | null } | null> {
  const row = await db.telephonyThread.findFirst({ where: { chatId, kind: 'requester' }, select: { lineKey: true, remoteE164: true, ownerId: true, agentId: true } });
  return row ?? null;
}

// ── Views ────────────────────────────────────────────────────────────────────

export interface CallView {
  id: string;
  kind: 'call';
  direction: string;
  at: string;
  remote: string;
  callerKind: string;
  status: string;
  mode: string;
  durationSec: number;
  costEstimateMicros: number;
  turns: number;
  chatId: string | null;
  transcript?: Array<{ speaker: string; text: string; at: string }>;
}

export interface TextView {
  id: string;
  kind: 'text';
  direction: string;
  at: string;
  remote: string;
  senderKind: string | null;
  status: string;
  body: string | null;
  segments: number;
  costEstimateMicros: number;
  chatId: string | null;
}

const iso = (d: unknown) => new Date(d as any).toISOString();

/** A line's recent calls and texts, newest first, for its OWNER (transcripts and bodies included, until the retention sweep). */
export async function lineActivity(scope: { ownerId: string; agentId: string | null }, limit = 20): Promise<Array<CallView | TextView>> {
  const where = scope.agentId ? { ownerId: scope.ownerId, agentId: scope.agentId } : { ownerId: scope.ownerId, agentId: null };
  const [calls, texts] = await Promise.all([
    db.telephonyCall.findMany({ where, orderBy: { createdAt: 'desc' }, take: limit }),
    db.telephonyMessage.findMany({ where, orderBy: { createdAt: 'desc' }, take: limit }),
  ]);
  const callIds = calls.map((c: any) => c.id);
  const lines = callIds.length
    ? await db.telephonyTranscriptLine.findMany({ where: { callId: { in: callIds } }, orderBy: [{ callId: 'asc' }, { seq: 'asc' }], take: 2_000 })
    : [];
  const byCall = new Map<string, Array<{ speaker: string; text: string; at: string }>>();
  for (const l of lines) {
    const arr = byCall.get(l.callId) ?? [];
    arr.push({ speaker: l.speaker, text: l.text, at: iso(l.spokenAt) });
    byCall.set(l.callId, arr);
  }
  const out: Array<CallView | TextView> = [
    ...calls.map((c: any): CallView => ({
      id: c.id, kind: 'call', direction: c.direction, at: iso(c.createdAt), remote: formatPhone(c.remoteE164), callerKind: c.callerKind,
      status: c.status, mode: c.mode, durationSec: c.durationSec ?? 0, costEstimateMicros: c.costEstimateMicros ?? 0, turns: c.turns ?? 0,
      chatId: c.chatId ?? null, transcript: byCall.get(c.id) ?? [],
    })),
    ...texts.map((t: any): TextView => ({
      id: t.id, kind: 'text', direction: t.direction, at: iso(t.createdAt), remote: formatPhone(t.remoteE164), senderKind: t.senderKind ?? null,
      status: t.status, body: t.body ?? null, segments: t.segments ?? 1, costEstimateMicros: t.costEstimateMicros ?? 0, chatId: t.chatId ?? null,
    })),
  ];
  return out.sort((a, b) => (a.at < b.at ? 1 : a.at > b.at ? -1 : 0)).slice(0, limit);
}

/** Admin log — METADATA ONLY: masked numbers, statuses, durations, segments, costs. Never a body or a transcript. */
export async function adminLog(kind: 'calls' | 'texts', opts: { before?: string | null; limit?: number } = {}) {
  const limit = Math.min(opts.limit ?? TELEPHONY_LIMITS.listPage, TELEPHONY_LIMITS.listPage);
  const before = opts.before ? new Date(opts.before) : null;
  const where = before && !Number.isNaN(before.getTime()) ? { createdAt: { lt: before } } : {};
  if (kind === 'calls') {
    const rows = await db.telephonyCall.findMany({ where, orderBy: { createdAt: 'desc' }, take: limit });
    return rows.map((c: any) => ({
      id: c.id, at: iso(c.createdAt), direction: c.direction, remote: maskPhoneForDisplay(c.remoteE164), callerKind: c.callerKind, status: c.status,
      mode: c.mode, durationSec: c.durationSec ?? 0, turns: c.turns ?? 0, costEstimateMicros: c.costEstimateMicros ?? 0, endReason: c.endReason ?? null,
    }));
  }
  const rows = await db.telephonyMessage.findMany({ where, orderBy: { createdAt: 'desc' }, take: limit, select: { id: true, createdAt: true, direction: true, remoteE164: true, senderKind: true, status: true, segments: true, costEstimateMicros: true, keyword: true } });
  return rows.map((t: any) => ({
    id: t.id, at: iso(t.createdAt), direction: t.direction, remote: maskPhoneForDisplay(t.remoteE164), senderKind: t.senderKind ?? null, status: t.status,
    segments: t.segments ?? 1, costEstimateMicros: t.costEstimateMicros ?? 0, keyword: t.keyword ?? null,
  }));
}

/** One call with its transcript, for its owner only. */
export async function getCall(viewer: Viewer, callId: string): Promise<CallView> {
  const c = await db.telephonyCall.findFirst({ where: { id: callId, ownerId: viewer.id } });
  if (!c) throw notFound('Call not found');
  const lines = await db.telephonyTranscriptLine.findMany({ where: { callId }, orderBy: { seq: 'asc' }, take: 1_000 });
  return {
    id: c.id, kind: 'call', direction: c.direction, at: iso(c.createdAt), remote: formatPhone(c.remoteE164), callerKind: c.callerKind,
    status: c.status, mode: c.mode, durationSec: c.durationSec ?? 0, costEstimateMicros: c.costEstimateMicros ?? 0, turns: c.turns ?? 0, chatId: c.chatId ?? null,
    transcript: lines.map((l: any) => ({ speaker: l.speaker, text: l.text, at: iso(l.spokenAt) })),
  };
}

// ── Retention ────────────────────────────────────────────────────────────────

/** Clear transcripts and text bodies older than `days` (0 = keep). Bounded per pass. */
export async function runRetentionOnce(days: number, now = new Date()): Promise<{ lines: number; bodies: number }> {
  if (!days) return { lines: 0, bodies: 0 };
  const cutoff = new Date(now.getTime() - days * 86_400_000);
  const old = await db.telephonyCall.findMany({ where: { createdAt: { lt: cutoff }, transcriptPurgedAt: null }, select: { id: true }, take: 500 });
  let lines = 0;
  if (old.length) {
    const ids = old.map((c: any) => c.id);
    lines = (await db.telephonyTranscriptLine.deleteMany({ where: { callId: { in: ids } } })).count;
    await db.telephonyCall.updateMany({ where: { id: { in: ids } }, data: { transcriptPurgedAt: now, openingText: null } });
  }
  const bodies = (await db.telephonyMessage.updateMany({ where: { createdAt: { lt: cutoff }, bodyPurgedAt: null }, data: { body: null, bodyPurgedAt: now } })).count;
  return { lines, bodies };
}

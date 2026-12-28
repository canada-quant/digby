/**
 * Account-Level Ambient Watch Service (Phase 2 — Auto-ON Personal Context & Inbox/Calendar Watch).
 *
 * Promotes proactive mail, calendar, and document monitoring out of per-chat
 * settings and into Account → Integrations so:
 *   1. Connecting Google Workspace or Microsoft 365 automatically turns on
 *      personal inbox & calendar watching for adult accounts (respecting
 *      explicit opt-out: turning it OFF sets `optedOut: true` and never
 *      re-enables silently on reconnect).
 *   2. Findings are account-owned (backed by a hidden system `NamedAgent` row
 *      with `homeChatId: null` and canonical sentinel description
 *      `ACCOUNT_WATCH_DESCRIPTION` — zero Prisma schema migration, invisible
 *      to `listNamedAgents` / agent slot caps, zero noisy `"Proactive pass"`
 *      notes dumped into any chat).
 *   3. Clicking any finding card opens a dedicated 1-chat-per-card thread
 *      (`finding-chat.service.ts`) instead of landing in a recurring briefing.
 *   4. Each pass feeds sanitized, provenance-tagged personal context into the
 *      user's Temporal Knowledge Graph across EVERY chat and coding session
 *      (`ambient-context-enricher.ts`, controlled by `personalContextEnabled`).
 */

import prisma from '../../../config/database';
import { AppError } from '../../../middleware/app-error';
import logger from '../../../utils/logger';
import { storeGet, storePut } from '../memory/context-store';
import { NAMED_AGENTS_DISABLED_MESSAGE, namedAgentsDisabled } from '../named-agents/named-agent-limits';
import { passDueNow } from '../named-agents/proactive/proactive-clock';
import {
  ACCOUNT_WATCH_DESCRIPTION,
  DEFAULT_PROACTIVE_SETTINGS,
  PROACTIVE_CADENCE_HOURS,
  PROACTIVE_LIMITS,
  PROACTIVE_SOURCES,
  mergeProactiveSettings,
  normalizeProactiveSettings,
  type ProactiveSettings,
  type ProactiveSettingsPatch,
  type ProactiveSource,
} from '../named-agents/proactive/proactive-limits';
import { ownerTimeZone, passRunning, runProactivePass, takePassLease } from '../named-agents/proactive/proactive-pass';
import { sourceAvailability, type SourceAvailability } from '../named-agents/proactive/proactive-sources';
import { isPlatformSystemMailbox } from '../email/system-mailbox';

export { ACCOUNT_WATCH_DESCRIPTION };
export const ACCOUNT_WATCH_NAME = 'Digby Personal Context';
export const ACCOUNT_WATCH_PREF_NS = 'account-ambient-watch';
export const AMBIENT_WATCH_CRON_JOB_ID = 'ambient-watch';
export const AMBIENT_WATCH_CRON_INTERVAL_SEC = 600;

const ACCOUNT_WATCH_INSTRUCTIONS = [
  'Watch the owner’s connected mail, calendar, and documents for anything genuinely actionable or time-sensitive across their work and personal life.',
  'Surface upcoming deadlines, vendor/client/family replies that need a decision, unanswered sent threads (open loops), and meetings that need preparation.',
  'Skip newsletters, marketing, automated receipts with no action required, and unsolicited cold sales outreach.',
].join(' ');

const MAX_USERS_PER_CRON_TICK = 40;
const MAX_PASSES_PER_CRON_TICK = 6;
const CONNECTED_USER_PAGE_SIZE = 200;
const CONNECTED_USER_MAX_PAGES = 50;

export interface AccountWatchPref {
  optedOut?: boolean;
  autoEnabledAt?: string;
  /** Phase 3: feed sanitized entities & commitments into the user's cross-chat Knowledge Graph (default true). */
  personalContextEnabled?: boolean;
}

export interface AccountWatchStatusDto {
  enabled: boolean;
  optedOut: boolean;
  autoEnabled: boolean;
  personalContextEnabled: boolean;
  connected: boolean;
  available: SourceAvailability;
  settings: ProactiveSettings;
  timezone: string;
  timezoneKnown: boolean;
  running: boolean;
  lastPass: { at: string | null; status: string | null; stats: unknown } | null;
  openFindingsCount: number;
  switchedOff: boolean;
  limits: {
    cadenceHours: readonly number[];
    newPerPassMax: number;
    draftsPerPassMax: number;
    waitingThresholdDays: number;
  };
}

export type AccountWatchPatch = ProactiveSettingsPatch & {
  enabled?: boolean;
  personalContextEnabled?: boolean;
};

const SOURCE_LABEL: Record<ProactiveSource, string> = {
  mail: 'mail (Gmail or Outlook)',
  calendar: 'a calendar (Google or Outlook)',
  documents: 'documents (Google Drive or OneDrive)',
};

export function hasAnyAvailableSource(avail: SourceAvailability): boolean {
  return PROACTIVE_SOURCES.some((s) => avail[s].length > 0);
}

export async function readAccountWatchPref(userId: string): Promise<AccountWatchPref> {
  try {
    return (await storeGet<AccountWatchPref>([ACCOUNT_WATCH_PREF_NS, userId], 'pref')) ?? {};
  } catch {
    return {};
  }
}

export async function writeAccountWatchPref(userId: string, pref: AccountWatchPref): Promise<void> {
  await storePut([ACCOUNT_WATCH_PREF_NS, userId], 'pref', pref as Record<string, unknown>);
}

/** True unless the user explicitly disabled ambient personal context ingestion. */
export async function isPersonalContextEnabled(userId: string): Promise<boolean> {
  const pref = await readAccountWatchPref(userId);
  return pref.personalContextEnabled !== false;
}

/** True if `userId` belongs to this instance's configured platform system mailbox (SMTP/IMAP). */
async function isSystemMailboxUser(userId: string): Promise<boolean> {
  try {
    if (typeof (prisma as any)?.user?.findUnique !== 'function') return false;
    const user = await prisma.user.findUnique({ where: { id: userId }, select: { email: true } });
    return isPlatformSystemMailbox(user?.email);
  } catch {
    return false;
  }
}

/** Find or create the hidden account-level NamedAgent anchor (`homeChatId: null`). */
export async function ensureAccountWatchAgent(userId: string): Promise<{ id: string } | null> {
  const user = await prisma.user.findUnique({
    where: { id: userId },
    select: { id: true, email: true, isChild: true, isActive: true, deletedAt: true },
  });
  if (!user || user.isChild || user.isActive === false || user.deletedAt) return null;
  // Never enroll the instance's shared platform SMTP/IMAP mailbox into Ambient Watch.
  if (isPlatformSystemMailbox(user.email)) return null;

  const existing = await prisma.namedAgent.findFirst({
    where: { ownerId: userId, description: ACCOUNT_WATCH_DESCRIPTION, archivedAt: null },
    select: { id: true },
  });
  if (existing) return existing;

  try {
    const created = await prisma.namedAgent.create({
      data: {
        ownerId: userId,
        name: ACCOUNT_WATCH_NAME,
        description: ACCOUNT_WATCH_DESCRIPTION,
        emoji: null,
        color: '#6366f1',
        instructions: ACCOUNT_WATCH_INSTRUCTIONS,
        status: 'active',
        homeChatId: null,
        readsUserMemory: false,
      },
      select: { id: true },
    });
    return created;
  } catch (err: any) {
    // Race recovery: re-read if another request created it simultaneously
    const retry = await prisma.namedAgent.findFirst({
      where: { ownerId: userId, description: ACCOUNT_WATCH_DESCRIPTION, archivedAt: null },
      select: { id: true },
    });
    if (retry) return retry;
    logger.warn(`ambient-watch: failed to ensure account anchor for ${userId}: ${err?.message ?? err}`);
    return null;
  }
}

/**
 * Auto-enable account-level ambient watch whenever an adult user has Google or
 * Microsoft connected AND has not explicitly opted out.
 * Safe to call repeatedly (idempotent) from OAuth callbacks, status reads, and cron.
 */
export async function ensureAccountWatchAutoEnabled(
  userId: string,
  opts: { now?: Date; available?: SourceAvailability } = {},
): Promise<{ enabled: boolean; justAutoEnabled: boolean; agentId: string | null }> {
  if (namedAgentsDisabled()) return { enabled: false, justAutoEnabled: false, agentId: null };

  const pref = await readAccountWatchPref(userId);
  if (pref.optedOut === true) return { enabled: false, justAutoEnabled: false, agentId: null };

  const avail = opts.available ?? (await sourceAvailability(userId, null).catch(() => ({ mail: [], calendar: [], documents: [] })));
  if (!hasAnyAvailableSource(avail)) return { enabled: false, justAutoEnabled: false, agentId: null };

  const agent = await ensureAccountWatchAgent(userId);
  if (!agent) return { enabled: false, justAutoEnabled: false, agentId: null };

  const existing = await prisma.namedAgentProactive.findFirst({
    where: { agentId: agent.id, ownerId: userId },
    select: { agentId: true, enabled: true, settings: true },
  });

  if (existing) {
    // Already provisioned — honor its current enabled flag (if false without optedOut, don't override)
    return { enabled: existing.enabled === true, justAutoEnabled: false, agentId: agent.id };
  }

  const now = opts.now ?? new Date();
  const initialSettings: ProactiveSettings = {
    ...DEFAULT_PROACTIVE_SETTINGS,
    sources: {
      mail: avail.mail.length > 0,
      calendar: avail.calendar.length > 0,
      documents: avail.documents.length > 0,
    },
    // Personal life happens on weekends too (lessons, family replies, travel).
    weekdaysOnly: false,
  };

  await prisma.namedAgentProactive.upsert({
    where: { agentId: agent.id },
    create: { agentId: agent.id, ownerId: userId, enabled: true, settings: initialSettings as any },
    update: {},
  });

  await writeAccountWatchPref(userId, {
    ...pref,
    optedOut: false,
    autoEnabledAt: pref.autoEnabledAt ?? now.toISOString(),
    personalContextEnabled: pref.personalContextEnabled ?? true,
  }).catch(() => undefined);

  logger.info(`ambient-watch: auto-enabled account watch for user ${userId}`);
  return { enabled: true, justAutoEnabled: true, agentId: agent.id };
}

/** GET /ambient-watch/status — full account-level watch state for Account → Integrations. */
export async function getAccountWatchStatus(
  userId: string,
  opts: { now?: Date; available?: SourceAvailability } = {},
): Promise<AccountWatchStatusDto> {
  const now = opts.now ?? new Date();
  const switchedOff = namedAgentsDisabled();
  const systemMailbox = await isSystemMailboxUser(userId);
  const emptyAvail: SourceAvailability = { mail: [], calendar: [], documents: [] };
  const avail = systemMailbox
    ? emptyAvail
    : (opts.available ?? (await sourceAvailability(userId, null).catch(() => emptyAvail)));
  const connected = !systemMailbox && hasAnyAvailableSource(avail);

  if (connected && !switchedOff) {
    await ensureAccountWatchAutoEnabled(userId, { now, available: avail }).catch(() => undefined);
  }

  const [pref, tz, agent] = await Promise.all([
    readAccountWatchPref(userId),
    ownerTimeZone(userId),
    prisma.namedAgent.findFirst({
      where: { ownerId: userId, description: ACCOUNT_WATCH_DESCRIPTION, archivedAt: null },
      select: { id: true },
    }),
  ]);

  const [row, openFindingKeys] = await Promise.all([
    agent
      ? prisma.namedAgentProactive.findFirst({ where: { agentId: agent.id, ownerId: userId } })
      : Promise.resolve(null),
    prisma.namedAgentFinding.findMany({
      where: { ownerId: userId, status: 'open', agent: { archivedAt: null } },
      select: { key: true },
      distinct: ['key'],
      take: 100,
    }).catch(() => [] as Array<{ key: string }>),
  ]);
  const openFindingsCount = Array.isArray(openFindingKeys) ? openFindingKeys.length : 0;

  const settings = normalizeProactiveSettings(row?.settings ?? {
    ...DEFAULT_PROACTIVE_SETTINGS,
    sources: {
      mail: avail.mail.length > 0,
      calendar: avail.calendar.length > 0,
      documents: avail.documents.length > 0,
    },
    weekdaysOnly: false,
  });

  return {
    enabled: !switchedOff && !systemMailbox && row?.enabled === true,
    optedOut: pref.optedOut === true,
    autoEnabled: Boolean(pref.autoEnabledAt),
    personalContextEnabled: pref.personalContextEnabled !== false,
    connected,
    available: avail,
    settings,
    timezone: tz.tz,
    timezoneKnown: tz.known,
    running: passRunning(row?.passStartedAt, now),
    lastPass:
      row?.lastPassAt || row?.lastPassStatus
        ? {
            at: row.lastPassAt ? new Date(row.lastPassAt).toISOString() : null,
            status: row.lastPassStatus ?? null,
            stats: row.lastPassStats ?? null,
          }
        : null,
    openFindingsCount,
    switchedOff,
    limits: {
      cadenceHours: PROACTIVE_CADENCE_HOURS,
      newPerPassMax: PROACTIVE_LIMITS.newPerPassMax,
      draftsPerPassMax: PROACTIVE_LIMITS.draftsPerPassMax,
      waitingThresholdDays: PROACTIVE_LIMITS.waitingThresholdDays,
    },
  };
}

/** PUT /ambient-watch/settings — update account-level ambient watch & personal context preferences. */
export async function updateAccountWatchSettings(
  userId: string,
  patch: AccountWatchPatch,
  opts: { now?: Date; available?: SourceAvailability } = {},
): Promise<AccountWatchStatusDto> {
  const now = opts.now ?? new Date();
  const avail = opts.available ?? (await sourceAvailability(userId, null).catch(() => ({ mail: [], calendar: [], documents: [] })));
  const pref = await readAccountWatchPref(userId);

  const agent = await ensureAccountWatchAgent(userId);
  if (!agent) throw new AppError(403, 'Ambient watch is not available for this account.');

  const row = await prisma.namedAgentProactive.findFirst({ where: { agentId: agent.id, ownerId: userId } });
  const current = normalizeProactiveSettings(row?.settings ?? { ...DEFAULT_PROACTIVE_SETTINGS, weekdaysOnly: false });
  const merged = mergeProactiveSettings(current, patch);
  if (!merged.ok) throw new AppError(400, merged.error);

  const settings = merged.settings;
  const wasEnabled = row?.enabled === true;
  const enabled = patch.enabled === undefined ? wasEnabled : patch.enabled === true;

  if (enabled && namedAgentsDisabled()) {
    throw new AppError(403, NAMED_AGENTS_DISABLED_MESSAGE);
  }

  for (const s of PROACTIVE_SOURCES) {
    if (patch.sources?.[s] === true && !avail[s].length) {
      throw new AppError(400, `Connect ${SOURCE_LABEL[s]} in Account → Integrations first.`);
    }
  }
  if (enabled && !PROACTIVE_SOURCES.some((s) => settings.sources[s] && avail[s].length)) {
    throw new AppError(400, 'Choose at least one connected source (mail, calendar, or documents) to turn ambient watch on.');
  }

  await prisma.namedAgentProactive.upsert({
    where: { agentId: agent.id },
    create: { agentId: agent.id, ownerId: userId, enabled, settings: settings as any },
    update: { enabled, settings: settings as any },
  });

  const nextPref: AccountWatchPref = {
    ...pref,
    ...(patch.enabled !== undefined ? { optedOut: !enabled } : {}),
    ...(patch.personalContextEnabled !== undefined ? { personalContextEnabled: Boolean(patch.personalContextEnabled) } : {}),
  };
  await writeAccountWatchPref(userId, nextPref);

  return getAccountWatchStatus(userId, { now, available: avail });
}

/** POST /ambient-watch/run — trigger an immediate bounded ambient watch pass for the caller. */
export async function runAccountWatchNow(
  userId: string,
  opts: { now?: Date } = {},
): Promise<{ started: boolean; reason?: string }> {
  const now = opts.now ?? new Date();
  if (namedAgentsDisabled()) throw new AppError(403, NAMED_AGENTS_DISABLED_MESSAGE);
  if (await isSystemMailboxUser(userId)) return { started: false, reason: 'system_mailbox' };

  await ensureAccountWatchAutoEnabled(userId, { now });
  const agent = await prisma.namedAgent.findFirst({
    where: { ownerId: userId, description: ACCOUNT_WATCH_DESCRIPTION, archivedAt: null },
    select: { id: true },
  });
  if (!agent) return { started: false, reason: 'not_connected' };

  const row = await prisma.namedAgentProactive.findFirst({
    where: { agentId: agent.id, ownerId: userId },
    select: { enabled: true, passStartedAt: true },
  });
  if (!row?.enabled) return { started: false, reason: 'disabled' };
  if (passRunning(row.passStartedAt, now)) return { started: false, reason: 'already_running' };

  const leased = await takePassLease(agent.id, userId, now);
  if (!leased) return { started: false, reason: 'already_running' };

  void runProactivePass(agent.id, userId, { trigger: 'manual', leased: true }).catch((err: any) =>
    logger.warn(`ambient-watch: manual pass for ${userId} failed: ${err?.message ?? err}`),
  );
  return { started: true };
}

/**
 * Enumerate EVERY connected user id (Google + Microsoft OAuth tokens) by paging
 * each token table on `id` — never a fixed first page, which would silently
 * skip every connected account past it. Platform system mailboxes are excluded.
 * Returns a stable, de-duplicated, sorted list.
 */
async function listConnectedUserIds(): Promise<string[]> {
  const ids = new Set<string>();
  for (const model of [prisma.googleOAuthToken, prisma.microsoftOAuthToken] as any[]) {
    let cursor: { id: string } | undefined;
    for (let page = 0; page < CONNECTED_USER_MAX_PAGES; page += 1) {
      const rows: Array<{ id?: string; userId?: string; email?: string | null }> =
        (await model
          .findMany({
            select: { id: true, userId: true, email: true },
            orderBy: { id: 'asc' },
            take: CONNECTED_USER_PAGE_SIZE,
            ...(cursor ? { cursor, skip: 1 } : {}),
          })
          .catch(() => [])) ?? [];
      for (const r of rows) {
        if (r.userId && !isPlatformSystemMailbox(r.email)) ids.add(r.userId);
      }
      if (rows.length < CONNECTED_USER_PAGE_SIZE) break;
      const lastId = rows[rows.length - 1]?.id;
      if (!lastId) break;
      cursor = { id: lastId };
    }
  }
  return [...ids].sort();
}

/**
 * Durable worker cron (`ambient-watch`, every 10 min):
 *   1. Discovers adult users with connected Google or Microsoft accounts.
 *   2. Auto-enables account watch for any connected user who never opted out.
 *   3. Runs up to `MAX_PASSES_PER_CRON_TICK` due passes (respecting quiet hours & cadence).
 * Never throws — returns a compact <=200-char status summary for `cron_jobs.lastStatus`.
 */
export async function runAmbientWatchCronOnce(opts: { now?: Date } = {}): Promise<string> {
  if (namedAgentsDisabled()) return 'ambient watch: off (NAMED_AGENTS_DISABLED)';
  const now = opts.now ?? new Date();

  try {
    const allUserIds = await listConnectedUserIds();
    if (!allUserIds.length) return 'ambient watch: 0 connected accounts';

    // Rotate the per-tick window deterministically from the tick clock so that
    // every connected user is reached over successive ticks — a fixed prefix of
    // the token tables must never starve users past it.
    const tick = Math.floor(now.getTime() / (AMBIENT_WATCH_CRON_INTERVAL_SEC * 1000));
    const offset = (tick * MAX_USERS_PER_CRON_TICK) % allUserIds.length;
    const userIds = [...allUserIds.slice(offset), ...allUserIds.slice(0, offset)].slice(0, MAX_USERS_PER_CRON_TICK);

    let autoEnabled = 0;
    let ran = 0;
    let skipped = 0;

    for (const userId of userIds) {
      if (ran >= MAX_PASSES_PER_CRON_TICK) break;
      try {
        const ensured = await ensureAccountWatchAutoEnabled(userId, { now });
        if (ensured.justAutoEnabled) autoEnabled += 1;
        if (!ensured.enabled || !ensured.agentId) {
          skipped += 1;
          continue;
        }
        const row = await prisma.namedAgentProactive.findFirst({
          where: { agentId: ensured.agentId, ownerId: userId, enabled: true },
          select: { settings: true, lastPassAt: true, passStartedAt: true },
        });
        if (!row || passRunning(row.passStartedAt, now)) {
          skipped += 1;
          continue;
        }
        const settings = normalizeProactiveSettings(row.settings);
        const { tz } = await ownerTimeZone(userId);
        const lastPassAt = row.lastPassAt ? new Date(row.lastPassAt) : null;
        if (!passDueNow(now, settings, tz, lastPassAt)) {
          skipped += 1;
          continue;
        }
        await runProactivePass(ensured.agentId, userId, { trigger: 'schedule' });
        ran += 1;
      } catch (err: any) {
        logger.warn(`ambient-watch: cron user ${userId} skipped: ${err?.message ?? err}`);
        skipped += 1;
      }
    }

    return `ambient watch: checked=${userIds.length} ran=${ran} auto_on=${autoEnabled} skipped=${skipped}`.slice(0, 200);
  } catch (err: any) {
    logger.warn(`ambient-watch: cron pass error: ${err?.message ?? err}`);
    return `ambient watch: error (${err?.name ?? 'Error'})`.slice(0, 200);
  }
}

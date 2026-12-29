/**
 * SUP-5 proactive agents — the owner's side: the setting, "run a pass now",
 * and the findings list and its actions.
 *
 * TENANCY. Every call starts at ownedAgentForViewer (named-agents.service): an
 * agent the caller does not own is a 404 exactly like a missing one, and a
 * Digby Kids account is refused (403) — the routes' rejectChild is the first
 * fence. Every query below is scoped by the agent AND the owner.
 *
 * THE SETTING (named_agent_proactive): opt-in, the sources (each a separate
 * switch, and a source can only be switched ON when one of its providers is
 * connected and the agent's tools keep it), the cadence (every 2 / 4 / 8 hours
 * in working hours, plus the morning pass), working and quiet hours — read in
 * the owner's timezone. Saving re-syncs the managed schedule.
 */

import prisma from '../../../../config/database';
import { AppError } from '../../../../middleware/app-error';
import { ownedAgentForViewer, type NamedAgentViewer } from '../named-agents.service';
import { auditNamedAgent } from '../named-agent-ops';
import {
  PROACTIVE_CADENCE_HOURS, PROACTIVE_LIMITS, PROACTIVE_SOURCES, mergeProactiveSettings, normalizeFindingStatus, normalizeProactiveSettings,
  type FindingStatus, type ProactiveSettings, type ProactiveSettingsPatch, type ProactiveSource,
} from './proactive-limits';
import { sourceAvailability, type SourceAvailability } from './proactive-sources';
import { ownerTimeZone, passRunning, runProactivePass, takePassLease } from './proactive-pass';
import { syncProactiveSchedule } from './proactive-schedule';

export interface ProactiveView {
  agentId: string;
  enabled: boolean;
  settings: ProactiveSettings;
  /** Per source, the providers this agent can read now (connected ∩ its tools). */
  available: SourceAvailability;
  timezone: string;
  /** False when the owner never told Digby their timezone (UTC is used). */
  timezoneKnown: boolean;
  agentStatus: 'active' | 'paused' | 'stopped';
  nextPassAt: Date | null;
  running: boolean;
  lastPass: { at: Date | null; status: string | null; stats: unknown } | null;
  counts: Record<FindingStatus, number>;
  limits: {
    cadenceHours: readonly number[];
    newPerPassMax: number;
    draftsPerPassMax: number;
    escalationsPerDayMax: number;
    waitingThresholdDays: number;
    snoozeMaxHours: number;
  };
}

const SOURCE_LABEL: Record<ProactiveSource, string> = { mail: 'mail (Gmail or Outlook)', calendar: 'a calendar (Google or Outlook)', documents: 'documents (Google Drive or OneDrive)' };

async function viewFor(ownerId: string, agent: { id: string; status: 'active' | 'paused' | 'stopped'; toolGroups?: unknown }, now = new Date()): Promise<ProactiveView> {
  const [row, groups, tz] = await Promise.all([
    prisma.namedAgentProactive.findFirst({ where: { agentId: agent.id, ownerId } }) as Promise<any>,
    prisma.namedAgent.findFirst({ where: { id: agent.id, ownerId }, select: { toolGroups: true } }) as Promise<any>,
    ownerTimeZone(ownerId),
  ]);
  const settings = normalizeProactiveSettings(row?.settings);
  const [available, schedule, counts] = await Promise.all([
    sourceAvailability(ownerId, groups?.toolGroups ?? null),
    row?.scheduleId ? prisma.chatSchedule.findFirst({ where: { id: row.scheduleId, userId: ownerId }, select: { nextRunAt: true, enabled: true } }) as Promise<any> : Promise.resolve(null),
    findingCounts(agent.id, ownerId, now),
  ]);
  const enabled = row?.enabled === true;
  return {
    agentId: agent.id,
    enabled,
    settings,
    available,
    timezone: tz.tz,
    timezoneKnown: tz.known,
    agentStatus: agent.status,
    nextPassAt: enabled && agent.status === 'active' && schedule?.enabled ? schedule.nextRunAt ?? null : null,
    running: passRunning(row?.passStartedAt, now),
    lastPass: row?.lastPassAt || row?.lastPassStatus ? { at: row.lastPassAt ?? null, status: row.lastPassStatus ?? null, stats: row.lastPassStats ?? null } : null,
    counts,
    limits: {
      cadenceHours: PROACTIVE_CADENCE_HOURS,
      newPerPassMax: PROACTIVE_LIMITS.newPerPassMax,
      draftsPerPassMax: PROACTIVE_LIMITS.draftsPerPassMax,
      escalationsPerDayMax: PROACTIVE_LIMITS.escalationsPerDayMax,
      waitingThresholdDays: PROACTIVE_LIMITS.waitingThresholdDays,
      snoozeMaxHours: PROACTIVE_LIMITS.snoozeMaxHours,
    },
  };
}

/** A snooze whose time came is open again (read-time, scoped). */
async function wakeSnoozed(agentId: string, ownerId: string, now: Date): Promise<void> {
  await prisma.namedAgentFinding.updateMany({ where: { agentId, ownerId, status: 'snoozed', snoozedUntil: { lte: now } }, data: { status: 'open', snoozedUntil: null } });
}

async function findingCounts(agentId: string, ownerId: string, now: Date): Promise<Record<FindingStatus, number>> {
  await wakeSnoozed(agentId, ownerId, now);
  const [open, done, dismissed, snoozed] = await Promise.all(
    (['open', 'done', 'dismissed', 'snoozed'] as const).map((status) => prisma.namedAgentFinding.count({ where: { agentId, ownerId, status } })),
  );
  return { open, done, dismissed, snoozed };
}

/** GET — the setting, what can be read, the next pass and the last one. */
export async function getProactive(viewer: NamedAgentViewer, agentId: string): Promise<ProactiveView> {
  const { ownerId, agent } = await ownedAgentForViewer(viewer, agentId);
  // Self-heal: proactive is on and the agent active, but its schedule is gone
  // or off (expired after a long stretch with no slot, removed elsewhere) — re-arm it.
  if (agent.status === 'active') {
    const row = await prisma.namedAgentProactive.findFirst({ where: { agentId, ownerId }, select: { enabled: true, scheduleId: true } }) as any;
    if (row?.enabled) {
      const s = row.scheduleId ? await prisma.chatSchedule.findFirst({ where: { id: row.scheduleId, userId: ownerId }, select: { enabled: true } }) as any : null;
      if (!s?.enabled) await syncProactiveSchedule(ownerId, agentId).catch(() => undefined);
    }
  }
  return viewFor(ownerId, agent);
}

export type ProactiveUpdate = ProactiveSettingsPatch & { enabled?: boolean };

/** PUT — change the setting (validated), then re-sync the managed schedule. */
export async function updateProactive(viewer: NamedAgentViewer, agentId: string, patch: ProactiveUpdate): Promise<ProactiveView> {
  const { ownerId, agent } = await ownedAgentForViewer(viewer, agentId);
  const row = await prisma.namedAgentProactive.findFirst({ where: { agentId, ownerId } }) as any;
  const current = normalizeProactiveSettings(row?.settings);
  const merged = mergeProactiveSettings(current, patch);
  if (!merged.ok) throw new AppError(400, merged.error);
  const settings = merged.settings;
  const wasEnabled = row?.enabled === true;
  const enabled = patch.enabled === undefined ? wasEnabled : patch.enabled === true;

  const groups = await prisma.namedAgent.findFirst({ where: { id: agentId, ownerId }, select: { toolGroups: true } }) as any;
  const available = await sourceAvailability(ownerId, groups?.toolGroups ?? null);
  // A source can only be switched ON when it is connected (and the agent's tools keep it).
  for (const s of PROACTIVE_SOURCES) {
    if (patch.sources?.[s] === true && !available[s].length) {
      throw new AppError(400, `Connect ${SOURCE_LABEL[s]} in Account → Integrations first${groups?.toolGroups ? ', and make sure this agent’s tools include it' : ''}.`);
    }
  }
  if (enabled && !PROACTIVE_SOURCES.some((s) => settings.sources[s] && available[s].length)) {
    throw new AppError(400, 'Choose at least one connected source (mail, calendar or documents) to turn proactive work on.');
  }

  await prisma.namedAgentProactive.upsert({
    where: { agentId },
    create: { agentId, ownerId, enabled, settings: settings as any },
    update: { enabled, settings: settings as any },
  });
  try {
    await syncProactiveSchedule(ownerId, agentId);
  } catch (err: any) {
    if (enabled && !wasEnabled) await prisma.namedAgentProactive.updateMany({ where: { agentId, ownerId }, data: { enabled: false } });
    throw new AppError(400, String(err?.message ?? 'Could not set up the proactive schedule.'));
  }
  const action = enabled && !wasEnabled ? 'agent.proactive_enabled' : !enabled && wasEnabled ? 'agent.proactive_disabled' : 'agent.proactive_changed';
  await auditNamedAgent(ownerId, action, { agentId, sources: PROACTIVE_SOURCES.filter((s) => settings.sources[s]), cadenceHours: settings.cadenceHours });
  return viewFor(ownerId, agent);
}

/** POST — run a pass now (in the background). 409 while paused / stopped, off, or already running. */
export async function runProactiveNow(viewer: NamedAgentViewer, agentId: string): Promise<{ started: true; startedAt: Date }> {
  const { ownerId, agent } = await ownedAgentForViewer(viewer, agentId);
  if (agent.status !== 'active') throw new AppError(409, `${agent.name} is ${agent.status}. Resume it to run a pass.`);
  const row = await prisma.namedAgentProactive.findFirst({ where: { agentId, ownerId }, select: { enabled: true, passStartedAt: true } }) as any;
  if (!row?.enabled) throw new AppError(409, 'Turn proactive work on first.');
  const now = new Date();
  if (!(await takePassLease(agentId, ownerId, now))) throw new AppError(409, 'A pass is already running. It usually takes a minute or two.');
  void runProactivePass(agentId, ownerId, { trigger: 'manual', leased: true }).catch(() => undefined);
  return { started: true, startedAt: now };
}

// ── Findings ─────────────────────────────────────────────────────────────────

export interface FindingDto {
  id: string;
  kind: string;
  status: FindingStatus;
  snoozedUntil: Date | null;
  source: string;
  title: string;
  summary: string;
  dueAt: Date | null;
  action: Record<string, unknown> | null;
  seenCount: number;
  lastSeenAt: Date;
  resolvedAt: Date | null;
  createdAt: Date;
}

const FINDING_SELECT = {
  id: true, kind: true, status: true, snoozedUntil: true, source: true, title: true, summary: true, dueAt: true, action: true,
  seenCount: true, lastSeenAt: true, resolvedAt: true, createdAt: true,
} as const;

function toDto(r: any): FindingDto {
  return {
    id: r.id, kind: r.kind, status: normalizeFindingStatus(r.status), snoozedUntil: r.snoozedUntil ?? null, source: r.source,
    title: r.title, summary: r.summary ?? '', dueAt: r.dueAt ?? null,
    action: r.action && typeof r.action === 'object' && !Array.isArray(r.action) ? r.action : null,
    seenCount: r.seenCount ?? 1, lastSeenAt: r.lastSeenAt, resolvedAt: r.resolvedAt ?? null, createdAt: r.createdAt,
  };
}

interface Cursor { t: string; id: string }
const encodeCursor = (c: Cursor) => Buffer.from(JSON.stringify(c), 'utf8').toString('base64url');
function decodeCursor(raw: unknown): Cursor | null {
  if (typeof raw !== 'string' || !raw || raw.length > 400) return null;
  try {
    const v = JSON.parse(Buffer.from(raw, 'base64url').toString('utf8'));
    return typeof v?.t === 'string' && typeof v?.id === 'string' && !Number.isNaN(Date.parse(v.t)) ? { t: v.t, id: v.id } : null;
  } catch {
    return null;
  }
}

/** GET — the agent's findings, newest first, by status ('all' = every status), cursor-paginated. */
export async function listFindings(
  viewer: NamedAgentViewer,
  agentId: string,
  q: { status?: FindingStatus | 'all'; before?: string | null; limit?: number },
): Promise<{ findings: FindingDto[]; nextCursor: string | null; counts: Record<FindingStatus, number> }> {
  const { ownerId } = await ownedAgentForViewer(viewer, agentId);
  const now = new Date();
  const counts = await findingCounts(agentId, ownerId, now);
  const limit = Math.min(Math.max(1, Math.floor(q.limit ?? PROACTIVE_LIMITS.findingsPageDefault)), PROACTIVE_LIMITS.findingsPageMax);
  const cursor = decodeCursor(q.before);
  const rows = await prisma.namedAgentFinding.findMany({
    where: {
      agentId, ownerId,
      ...(q.status && q.status !== 'all' ? { status: q.status } : {}),
      ...(cursor ? { OR: [{ createdAt: { lt: new Date(cursor.t) } }, { createdAt: new Date(cursor.t), id: { lt: cursor.id } }] } : {}),
    },
    orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
    take: limit + 1,
    select: FINDING_SELECT,
  }) as any[];
  const page = rows.slice(0, limit);
  const last = page[page.length - 1];
  return {
    findings: page.map(toDto),
    nextCursor: rows.length > limit && last ? encodeCursor({ t: new Date(last.createdAt).toISOString(), id: last.id }) : null,
    counts,
  };
}

export interface FindingActionInput {
  status: FindingStatus;
  /** For 'snoozed': how long. */
  snoozeHours?: number;
}

/** PATCH — mark done, dismiss, snooze or reopen one finding. A dismissed finding is never brought back by a pass. */
export async function actOnFinding(viewer: NamedAgentViewer, agentId: string, findingId: string, input: FindingActionInput): Promise<FindingDto> {
  const { ownerId } = await ownedAgentForViewer(viewer, agentId);
  const row = await prisma.namedAgentFinding.findFirst({ where: { id: findingId, agentId, ownerId }, select: { id: true } });
  if (!row) throw new AppError(404, 'Finding not found');
  const now = new Date();
  let data: Record<string, unknown>;
  switch (input.status) {
    case 'done': data = { status: 'done', resolvedAt: now, snoozedUntil: null }; break;
    case 'dismissed': data = { status: 'dismissed', resolvedAt: now, snoozedUntil: null }; break;
    case 'open': data = { status: 'open', resolvedAt: null, snoozedUntil: null }; break;
    case 'snoozed': {
      const h = Number(input.snoozeHours ?? 24);
      if (!Number.isFinite(h) || h < PROACTIVE_LIMITS.snoozeMinHours || h > PROACTIVE_LIMITS.snoozeMaxHours) {
        throw new AppError(400, `Snooze for ${PROACTIVE_LIMITS.snoozeMinHours} hour to ${PROACTIVE_LIMITS.snoozeMaxHours / 24} days.`);
      }
      data = { status: 'snoozed', snoozedUntil: new Date(now.getTime() + h * 3_600_000), resolvedAt: null };
      break;
    }
    default: throw new AppError(400, 'Unknown action');
  }
  const { count } = await prisma.namedAgentFinding.updateMany({ where: { id: findingId, agentId, ownerId }, data });
  if (count === 0) throw new AppError(404, 'Finding not found');
  void import('../../memory/commitments-cache')
    .then((m) => m.invalidateCommitmentsCacheForUser?.(ownerId))
    .catch(() => {});
  const updated = await prisma.namedAgentFinding.findFirst({ where: { id: findingId, agentId, ownerId }, select: FINDING_SELECT });
  return toDto(updated);
}

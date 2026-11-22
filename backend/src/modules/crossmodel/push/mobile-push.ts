/**
 * SUP-8 — mobile push: per-agent preferences, quiet hours, and the
 * privacy-safe payload every mobile notification is built from.
 *
 * WHAT NOTIFIES (each a category the user can mute per agent or account-wide):
 *   findings   a proactive pass (SUP-5) found something new for an agent
 *              (named-agents/proactive/proactive-pass.ts);
 *   decisions  Digby needs a decision — an owner question or a live ask_user
 *              card (the AGT-1 'question' seam, push/web-push-notify.ts);
 *   approvals  an approval waits — a staged consequential action or an
 *              ask-mode tool approval (the AGT-1 'approval' seam);
 *   handoffs   a run in an agent's conversation finished (the run-finished
 *              wake signal, classified by the chat's namedAgentId);
 *   runs       a run in an ordinary chat finished (account-wide only).
 *
 * SERVER-SIDE FILTERING: decideMobilePush runs before anything is sent, so a
 * muted category or a push inside quiet hours never leaves the instance. The
 * inbox still holds every approval and question — quiet hours only silence the
 * phone.
 *
 * PRIVACY: a push transits Apple / Google (and Expo's relay), so by default it
 * carries a FIXED title, a count and ids for the deep link — never message
 * text, an email subject, a question or a tool name. "Show previews" (default
 * OFF, per user) adds the agent's name and, for findings, the finding's short
 * title. buildMobilePushMessage is the only builder; callers cannot pass free
 * text except `preview`, which it drops unless previews are on.
 *
 * NO LOCK-SCREEN APPROVAL: the notification categories the app registers carry
 * Open / Review / Snooze only. Approve and Deny exist only inside the app,
 * behind device authentication and the normal API auth.
 *
 * IMPORT-TIME GRAPH: like web-push.service.ts, nothing here loads prisma, the
 * logger or push.service until first use — the hot paths that reach
 * notifyMobilePushLazy (the agent loop, the run finish, a proactive pass) keep
 * config/env out of their import graph.
 */

import { inHourWindow, localParts, safeTimeZone } from '../named-agents/proactive/proactive-clock';
import type { PushMessage } from './push.service';

// ── Vocabulary ──────────────────────────────────────────────────────────────

export const MOBILE_PUSH_CATEGORIES = ['findings', 'decisions', 'approvals', 'handoffs', 'runs'] as const;
export type MobilePushCategory = (typeof MOBILE_PUSH_CATEGORIES)[number];

/** The categories that can be set per agent ('runs' are ordinary chats — account-wide only). */
export const AGENT_PUSH_CATEGORIES = ['findings', 'decisions', 'approvals', 'handoffs'] as const;
export type AgentPushCategory = (typeof AGENT_PUSH_CATEGORIES)[number];

export type MobilePushKind = 'finding' | 'decision' | 'approval' | 'handoff_finished' | 'run_finished';

const KIND_CATEGORY: Record<MobilePushKind, MobilePushCategory> = {
  finding: 'findings',
  decision: 'decisions',
  approval: 'approvals',
  handoff_finished: 'handoffs',
  run_finished: 'runs',
};

/** The app's notification categories (apps/mobile/lib/notifications.ts): Open / Review / Snooze — never Approve or Deny. */
export const MOBILE_NOTIFICATION_CATEGORY = { approval: 'digby.approval', default: 'digby.default' } as const;

/** Android notification channels the app creates (apps/mobile/lib/notifications.ts). */
const MOBILE_CHANNEL: Record<MobilePushKind, string> = {
  finding: 'agents',
  handoff_finished: 'agents',
  decision: 'approvals',
  approval: 'approvals',
  run_finished: 'runs',
};

export const MOBILE_PUSH_LIMITS = Object.freeze({
  /** Per-agent overrides kept per user (pruned to the caller's live agents on every write). */
  agentsMax: 50,
  /** A preview (previews on only) is one line of at most this many characters. */
  previewChars: 120,
});

const ID_RE = /^[A-Za-z0-9_-]{1,128}$/;

// ── Preferences (pure) ──────────────────────────────────────────────────────

export interface MobilePushPrefsView {
  showPreviews: boolean;
  categories: Record<MobilePushCategory, boolean>;
  /** Per-agent overrides: an absent key follows the account-wide switch. */
  agents: Record<string, Partial<Record<AgentPushCategory, boolean>>>;
  /** Local whole hours [start, end), wrapping midnight; null = off. */
  quietHours: { startHour: number; endHour: number } | null;
  timeZone: string | null;
}

export function defaultMobilePushPrefs(): MobilePushPrefsView {
  return {
    showPreviews: false,
    categories: { findings: true, decisions: true, approvals: true, handoffs: true, runs: true },
    agents: {},
    quietHours: null,
    timeZone: null,
  };
}

const isHour = (v: unknown): v is number => typeof v === 'number' && Number.isInteger(v) && v >= 0 && v <= 23;

function normalizeAgentMap(raw: unknown): MobilePushPrefsView['agents'] {
  const out: MobilePushPrefsView['agents'] = {};
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return out;
  for (const [agentId, v] of Object.entries(raw as Record<string, unknown>).slice(0, MOBILE_PUSH_LIMITS.agentsMax)) {
    if (!ID_RE.test(agentId) || !v || typeof v !== 'object' || Array.isArray(v)) continue;
    const entry: Partial<Record<AgentPushCategory, boolean>> = {};
    for (const c of AGENT_PUSH_CATEGORIES) {
      const b = (v as Record<string, unknown>)[c];
      if (typeof b === 'boolean') entry[c] = b;
    }
    if (Object.keys(entry).length) out[agentId] = entry;
  }
  return out;
}

/** A stored row (or null) → the view. Anything malformed reads as the default. */
export function normalizeMobilePushPrefs(row: {
  showPreviews?: unknown; categories?: unknown; agentPrefs?: unknown; quietStartHour?: unknown; quietEndHour?: unknown; timeZone?: unknown;
} | null | undefined): MobilePushPrefsView {
  const prefs = defaultMobilePushPrefs();
  if (!row) return prefs;
  prefs.showPreviews = row.showPreviews === true;
  if (row.categories && typeof row.categories === 'object' && !Array.isArray(row.categories)) {
    for (const c of MOBILE_PUSH_CATEGORIES) {
      const b = (row.categories as Record<string, unknown>)[c];
      if (typeof b === 'boolean') prefs.categories[c] = b;
    }
  }
  prefs.agents = normalizeAgentMap(row.agentPrefs);
  if (isHour(row.quietStartHour) && isHour(row.quietEndHour) && row.quietStartHour !== row.quietEndHour) {
    prefs.quietHours = { startHour: row.quietStartHour, endHour: row.quietEndHour };
  }
  prefs.timeZone = typeof row.timeZone === 'string' && row.timeZone.trim() ? safeTimeZone(row.timeZone) : null;
  return prefs;
}

export function isMobileQuietTime(prefs: MobilePushPrefsView, now: Date): boolean {
  if (!prefs.quietHours) return false;
  const tz = safeTimeZone(prefs.timeZone ?? 'UTC');
  return inHourWindow(localParts(now, tz).hour, prefs.quietHours.startHour, prefs.quietHours.endHour);
}

export type MobilePushDecision = { send: true } | { send: false; reason: 'muted' | 'quiet' };

/**
 * Should this push go out? The per-agent switch wins over the account-wide
 * one (a user can mute one noisy agent, or turn findings off everywhere and
 * back on for one agent); quiet hours silence every category.
 */
export function decideMobilePush(
  prefs: MobilePushPrefsView,
  input: { category: MobilePushCategory; agentId?: string | null },
  now: Date = new Date(),
): MobilePushDecision {
  let on = prefs.categories[input.category] !== false;
  if (input.agentId && input.category !== 'runs') {
    const override = prefs.agents[input.agentId]?.[input.category as AgentPushCategory];
    if (typeof override === 'boolean') on = override;
  }
  if (!on) return { send: false, reason: 'muted' };
  if (isMobileQuietTime(prefs, now)) return { send: false, reason: 'quiet' };
  return { send: true };
}

/** The input a PUT may carry (validated by the route's zod schema first). */
export interface MobilePushPrefsPatch {
  showPreviews?: boolean;
  categories?: Partial<Record<MobilePushCategory, boolean>>;
  agents?: Record<string, Partial<Record<AgentPushCategory, boolean>> | null>;
  quietHours?: { startHour: number; endHour: number } | null;
  timeZone?: string | null;
}

/**
 * Merge a patch into the current view. `agents[id] = null` clears that agent's
 * overrides; agent ids outside `visibleAgentIds` (another user's, archived,
 * made up) are dropped — the stored map only ever names the caller's agents.
 */
export function mergeMobilePushPrefs(
  current: MobilePushPrefsView,
  patch: MobilePushPrefsPatch,
  visibleAgentIds: ReadonlySet<string>,
): MobilePushPrefsView {
  const next: MobilePushPrefsView = {
    showPreviews: patch.showPreviews ?? current.showPreviews,
    categories: { ...current.categories, ...pickBooleans(patch.categories, MOBILE_PUSH_CATEGORIES) },
    agents: {},
    quietHours: patch.quietHours === undefined ? current.quietHours : patch.quietHours && patch.quietHours.startHour !== patch.quietHours.endHour ? { ...patch.quietHours } : null,
    timeZone: patch.timeZone === undefined ? current.timeZone : patch.timeZone ? safeTimeZone(patch.timeZone) : null,
  };
  const merged: MobilePushPrefsView['agents'] = { ...current.agents };
  for (const [id, v] of Object.entries(patch.agents ?? {})) {
    if (v === null) { delete merged[id]; continue; }
    merged[id] = { ...(merged[id] ?? {}), ...pickBooleans(v, AGENT_PUSH_CATEGORIES) };
  }
  for (const [id, v] of Object.entries(merged)) {
    if (!visibleAgentIds.has(id) || !Object.keys(v).length) continue;
    if (Object.keys(next.agents).length >= MOBILE_PUSH_LIMITS.agentsMax) break;
    next.agents[id] = v;
  }
  return next;
}

function pickBooleans<K extends string>(src: Partial<Record<K, unknown>> | undefined, keys: readonly K[]): Partial<Record<K, boolean>> {
  const out: Partial<Record<K, boolean>> = {};
  if (!src) return out;
  for (const k of keys) if (typeof src[k] === 'boolean') out[k] = src[k] as boolean;
  return out;
}

// ── Payload (pure) ──────────────────────────────────────────────────────────

export interface MobilePushEvent {
  kind: MobilePushKind;
  /** The chat the event happened in (an opaque id; anything else is dropped). */
  chatId?: string | null;
  /** The agent it belongs to, when known (findings always; otherwise resolved from chatId). */
  agentId?: string | null;
  /** findings: how many are new. */
  count?: number;
  /** run_finished: a turn continuation ("task") rather than a queued turn. */
  continuation?: boolean;
  /** findings: the first finding's short title — sent ONLY when the user turned previews on. */
  preview?: string | null;
}

type Locale = 'en-CA' | 'fr-CA';

const COPY: Record<Locale, {
  title: Record<MobilePushKind, string>;
  body: { finding: (n: number) => string; decision: string; approval: string; handoff_finished: string; run_finished: string; task_finished: string };
}> = {
  'en-CA': {
    title: { finding: 'New findings', decision: 'Decision needed', approval: 'Approval needed', handoff_finished: 'Hand-off finished', run_finished: 'Digby' },
    body: {
      finding: (n) => (n === 1 ? 'An agent found 1 new item — tap to review.' : `An agent found ${n} new items — tap to review.`),
      decision: 'An agent needs your decision — tap to open.',
      approval: 'Digby is waiting for your go-ahead — tap to review.',
      handoff_finished: 'An agent finished work you handed off — tap to open.',
      run_finished: 'Your run finished — tap to open.',
      task_finished: 'Your task finished — tap to open.',
    },
  },
  // French typography (docs/I18N.md): a non-breaking space before : ; ? ! and typographic apostrophes.
  'fr-CA': {
    title: { finding: 'Nouveaux constats', decision: 'Décision requise', approval: 'Approbation requise', handoff_finished: 'Tâche confiée terminée', run_finished: 'Digby' },
    body: {
      finding: (n) => (n <= 1 ? 'Un agent a trouvé 1 nouvel élément — touchez pour le voir.' : `Un agent a trouvé ${n} nouveaux éléments — touchez pour les voir.`),
      decision: 'Un agent attend votre décision — touchez pour ouvrir.',
      approval: 'Digby attend votre feu vert — touchez pour examiner.',
      handoff_finished: 'Un agent a terminé le travail confié — touchez pour ouvrir.',
      run_finished: 'Votre exécution est terminée — touchez pour ouvrir.',
      task_finished: 'Votre tâche est terminée — touchez pour ouvrir.',
    },
  },
};

/** One line, bounded, no control characters. */
function clipPreview(text: unknown): string | null {
  if (typeof text !== 'string') return null;
  const one = text.replace(/[\u0000-\u001f\u007f]+/g, ' ').replace(/\s+/g, ' ').trim();
  if (!one) return null;
  return one.length > MOBILE_PUSH_LIMITS.previewChars ? `${one.slice(0, MOBILE_PUSH_LIMITS.previewChars - 1)}…` : one;
}

const openableChat = (id: unknown): string | undefined =>
  typeof id === 'string' && ID_RE.test(id) && !/^(anon|chatless)-/.test(id) ? id : undefined;

/** The deep link each kind opens (apps/mobile/lib/deep-links.ts parses the same shapes). */
export function mobilePushUrl(event: Pick<MobilePushEvent, 'kind' | 'agentId' | 'chatId'>): string {
  const agentId = typeof event.agentId === 'string' && ID_RE.test(event.agentId) ? event.agentId : undefined;
  const chatId = openableChat(event.chatId);
  switch (event.kind) {
    case 'finding':
      return agentId ? `digby://agent/${agentId}?tab=findings` : 'digby://agents';
    case 'decision':
    case 'approval':
      return chatId ? `digby://inbox?chat=${encodeURIComponent(chatId)}` : 'digby://inbox';
    case 'handoff_finished':
      return agentId ? `digby://agent/${agentId}?tab=activity` : chatId ? `digby://chat/${chatId}` : 'digby://agents';
    case 'run_finished':
    default:
      return chatId ? `digby://chat/${chatId}` : 'digby://chats';
  }
}

/**
 * The ONLY builder of a mobile push. Previews off (the default): a fixed title
 * and body with a count — the agent's name and any preview never leave the
 * instance. Previews on: the agent's emoji + name as the title and, for
 * findings, the first finding's short title as the body.
 */
export function buildMobilePushMessage(
  event: MobilePushEvent,
  ctx: { showPreviews: boolean; locale?: Locale | null; agent?: { id: string; name: string; emoji?: string | null } | null },
): PushMessage {
  const copy = COPY[ctx.locale === 'fr-CA' ? 'fr-CA' : 'en-CA'];
  const kind: MobilePushKind = event.kind in KIND_CATEGORY ? event.kind : 'run_finished';
  const count = Math.max(1, Math.min(99, Math.floor(Number(event.count ?? 1)) || 1));
  const agentId = ctx.agent?.id ?? (typeof event.agentId === 'string' && ID_RE.test(event.agentId) ? event.agentId : undefined);
  const chatId = openableChat(event.chatId);

  let title = copy.title[kind];
  let body: string =
    kind === 'finding' ? copy.body.finding(count)
      : kind === 'run_finished' ? (event.continuation ? copy.body.task_finished : copy.body.run_finished)
        : copy.body[kind];

  if (ctx.showPreviews && ctx.agent) {
    const name = clipPreview(ctx.agent.name);
    if (name) title = clipPreview(`${ctx.agent.emoji ? `${ctx.agent.emoji} ` : ''}${name} · ${copy.title[kind]}`) ?? title;
    const preview = kind === 'finding' ? clipPreview(event.preview) : null;
    if (preview) body = count > 1 ? `${preview} (+${count - 1})` : preview;
  }

  const data: Record<string, string> = {
    kind,
    url: mobilePushUrl({ kind, agentId, chatId }),
    ...(agentId ? { agentId } : {}),
    ...(kind === 'finding' ? { count: String(count) } : {}),
    // Counts changed: the app refreshes its widget snapshot when this arrives.
    ...(kind !== 'run_finished' ? { widget: '1' } : {}),
  };
  return {
    title,
    body,
    chatId,
    data,
    categoryId: kind === 'approval' ? MOBILE_NOTIFICATION_CATEGORY.approval : MOBILE_NOTIFICATION_CATEGORY.default,
    channelId: MOBILE_CHANNEL[kind],
    contentAvailable: kind !== 'run_finished',
  };
}

// ── Lazy deps ───────────────────────────────────────────────────────────────

type Prisma = typeof import('../../../config/database').default;
let _db: Prisma | null = null;
async function db(): Promise<Prisma> {
  if (!_db) _db = (await import('../../../config/database')).default;
  return _db;
}

async function logDebug(message: string): Promise<void> {
  try {
    (await import('../../../utils/logger')).default.debug(message);
  } catch { /* best-effort */ }
}

// ── Storage ─────────────────────────────────────────────────────────────────

/** The user's preferences (defaults when no row, or when the read fails — never throws). */
export async function loadMobilePushPrefs(userId: string): Promise<MobilePushPrefsView> {
  try {
    const row = await (await db()).mobilePushPrefs.findUnique({ where: { userId } });
    return normalizeMobilePushPrefs(row as any);
  } catch {
    return defaultMobilePushPrefs();
  }
}

/** A SUP-6 role that works with the agent (an org admin's see-only view does not). */
const WORKING_ROLES = new Set(['owner', 'manager', 'collaborator']);

/**
 * The agent ids whose notifications the caller may tune: their own live
 * agents and (SUP-6) the team agents they hold a role on.
 */
async function visibleAgentIds(userId: string): Promise<Set<string>> {
  const rows = await (await db()).namedAgent.findMany({ where: { ownerId: userId, archivedAt: null }, select: { id: true }, take: MOBILE_PUSH_LIMITS.agentsMax });
  const ids = new Set((rows as Array<{ id: string }>).map((r) => r.id));
  try {
    const { teamAgentIdsForViewer } = await import('../named-agents/team/team-access');
    for (const t of await teamAgentIdsForViewer(userId)) if (t.access.role && WORKING_ROLES.has(t.access.role)) ids.add(t.id);
  } catch { /* team agents unavailable: own agents only */ }
  return ids;
}

/** PUT — merge, prune to the caller's agents, upsert. Returns the saved view. */
export async function saveMobilePushPrefs(userId: string, patch: MobilePushPrefsPatch): Promise<MobilePushPrefsView> {
  const prisma = await db();
  const current = normalizeMobilePushPrefs((await prisma.mobilePushPrefs.findUnique({ where: { userId } })) as any);
  const next = mergeMobilePushPrefs(current, patch, await visibleAgentIds(userId));
  const data = {
    showPreviews: next.showPreviews,
    categories: next.categories as any,
    agentPrefs: next.agents as any,
    quietStartHour: next.quietHours?.startHour ?? null,
    quietEndHour: next.quietHours?.endHour ?? null,
    timeZone: next.timeZone,
  };
  await prisma.mobilePushPrefs.upsert({ where: { userId }, create: { userId, ...data }, update: data });
  return next;
}

// ── Send ────────────────────────────────────────────────────────────────────

/**
 * The agent behind one of the user's OWN chats (their home conversation, or —
 * SUP-6 — their own thread with a team agent); null for an ordinary chat, a
 * chat they do not own, or a failed read.
 */
async function agentForChat(userId: string, chatId: string | undefined): Promise<{ id: string; name: string; emoji: string | null } | null> {
  if (!chatId) return null;
  try {
    const prisma = await db();
    const chat = await prisma.crossModelChat.findFirst({ where: { id: chatId, userId }, select: { namedAgentId: true } }) as { namedAgentId: string | null } | null;
    if (!chat?.namedAgentId) return null;
    return await agentById(userId, chat.namedAgentId);
  } catch {
    return null;
  }
}

/** The agent, if the user owns it or (SUP-6) holds a working role on it as a team agent; else null. */
async function agentById(userId: string, agentId: string): Promise<{ id: string; name: string; emoji: string | null } | null> {
  try {
    const prisma = await db();
    const owned = await prisma.namedAgent.findFirst({ where: { id: agentId, ownerId: userId, archivedAt: null }, select: { id: true, name: true, emoji: true } }) as { id: string; name: string; emoji: string | null } | null;
    if (owned) return owned;
    const row = await prisma.namedAgent.findFirst({
      where: { id: agentId, archivedAt: null, NOT: { organizationId: null } },
      select: { id: true, name: true, emoji: true, ownerId: true, organizationId: true, archivedAt: true },
    }) as { id: string; name: string; emoji: string | null; ownerId: string; organizationId: string | null; archivedAt: Date | null } | null;
    if (!row) return null;
    const { resolveTeamAccess } = await import('../named-agents/team/team-access');
    const access = await resolveTeamAccess({ id: row.id, ownerId: row.ownerId, organizationId: row.organizationId, archivedAt: row.archivedAt }, userId);
    return access?.role && WORKING_ROLES.has(access.role) ? { id: row.id, name: row.name, emoji: row.emoji } : null;
  } catch {
    return null;
  }
}

async function userLocale(userId: string): Promise<Locale | null> {
  try {
    return await (await import('../ui-locale')).loadUserUiLocale(userId);
  } catch {
    return null;
  }
}

/**
 * Resolve the agent, apply the user's preferences and quiet hours, build the
 * payload and send. A run that finished in an agent's conversation is a
 * 'handoff_finished' (the handoffs switch); in an ordinary chat a
 * 'run_finished' (the runs switch). Never throws.
 */
export async function notifyMobilePush(userId: string, event: MobilePushEvent, now: Date = new Date()): Promise<{ sent: boolean; reason?: string }> {
  try {
    if (!userId || !event || !(event.kind in KIND_CATEGORY)) return { sent: false, reason: 'invalid' };
    // Cheapest check first: most accounts have no phone registered, and then
    // nothing else (preferences, the agent, the transport module) is loaded.
    let device: { id: string } | null = null;
    try {
      device = await (await db()).pushToken.findFirst({ where: { userId }, select: { id: true } });
    } catch {
      device = null; // unreadable = nothing to wake (and nothing else is loaded)
    }
    if (!device) return { sent: false, reason: 'no_devices' };
    const chatId = openableChat(event.chatId);
    const agent = event.agentId ? await agentById(userId, event.agentId) : await agentForChat(userId, chatId);
    const kind: MobilePushKind = event.kind === 'run_finished' && agent ? 'handoff_finished' : event.kind;
    const prefs = await loadMobilePushPrefs(userId);
    const verdict = decideMobilePush(prefs, { category: KIND_CATEGORY[kind], agentId: agent?.id ?? null }, now);
    if (!verdict.send) {
      await logDebug(`mobile-push: ${kind} for ${userId} not sent (${verdict.reason})`);
      return { sent: false, reason: verdict.reason };
    }
    const msg = buildMobilePushMessage({ ...event, kind, chatId }, { showPreviews: prefs.showPreviews, locale: await userLocale(userId), agent });
    const { deliverToUserDevices } = await import('./push.service');
    await deliverToUserDevices(userId, msg);
    return { sent: true };
  } catch (err: any) {
    await logDebug(`mobile-push: skipped (${err?.name ?? 'error'})`);
    return { sent: false, reason: 'error' };
  }
}

/** Fire-and-forget: returns immediately, never throws. */
export function notifyMobilePushLazy(userId: string | null | undefined, event: MobilePushEvent): void {
  if (!userId || typeof userId !== 'string') return;
  void notifyMobilePush(userId, event).catch(() => undefined);
}

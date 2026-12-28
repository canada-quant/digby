/**
 * Shared cross-channel slash command router + persistent DeadTargetRegistry.
 *
 * Commands (both `/` and `!` prefixes accepted so Slack/Matrix users where `/`
 * is reserved by the client have identical controls; Telegram `@BotName`
 * suffixes are stripped):
 *   - `/resume [query|id]`      Search owner's chats and rebind this thread
 *   - `/branch [name]`          Fork current chat via `branchChatFromMessage` and switch thread to branch
 *   - `/stop`                   Cancel active coding or chat-agent run on the bound chat
 *   - `/mute [30m|2h|1d|off]`   Zero-token harness-level mute window (ContextStoreEntry)
 *   - `/model [pick]`           Inspect or switch preferred coding/chat model
 *   - `/sethome`                Pin current channel + thread as owner's preferred home delivery target
 *   - `/status`                 Compact bound-chat / active-run / mute / model / home summary
 *
 * Reserved commands handled by existing adapters (`/start`, `/help`, `/new`,
 * `/reset`, `/learn`, `pair <CODE>`) are NEVER matched here.
 *
 * All state persists in `ContextStoreEntry` (zero Prisma migrations) and fails
 * open when the store is unavailable in isolated unit tests.
 */

import prisma from '../../../config/database';
import logger from '../../../utils/logger';
import { storeDelete, storeGet, storePut } from '../memory/context-store';
import type { InboundChannel, ReplyTarget } from './inbound.types';

export type SlashChannel = InboundChannel | 'telegram';

export type SlashCommandName =
  | 'resume'
  | 'branch'
  | 'stop'
  | 'mute'
  | 'model'
  | 'sethome'
  | 'status';

const KNOWN_COMMANDS: ReadonlySet<string> = new Set<SlashCommandName>([
  'resume',
  'branch',
  'stop',
  'mute',
  'model',
  'sethome',
  'status',
]);

export interface ParsedSlashCommand {
  prefix: '/' | '!';
  name: SlashCommandName;
  args: string;
  raw: string;
}

const SLASH_CMD_RE = /^([/!])([a-z][a-z0-9_-]{0,31})(?:@[A-Za-z0-9_]+)?(?:\s+([\s\S]*))?$/i;

/**
 * Parse a cross-channel slash (`/` or `!`) command.
 * Returns `null` for ordinary messages and for adapter-owned commands
 * (`/start`, `/help`, `/new`, `/reset`, `/learn`, `pair <CODE>`).
 */
export function parseInboundSlashCommand(rawText: string): ParsedSlashCommand | null {
  const trimmed = String(rawText ?? '').trim();
  if (!trimmed || (trimmed[0] !== '/' && trimmed[0] !== '!')) return null;
  const match = SLASH_CMD_RE.exec(trimmed);
  if (!match) return null;
  const prefix = match[1] as '/' | '!';
  const name = match[2].toLowerCase();
  if (!KNOWN_COMMANDS.has(name)) return null;
  return {
    prefix,
    name: name as SlashCommandName,
    args: String(match[3] ?? '').trim(),
    raw: trimmed,
  };
}

// ── Harness-level zero-token mute store (ContextStoreEntry) ──────────────────

const MUTE_STORE_KIND = 'inbound-mute';
const HOME_STORE_KIND = 'inbound-home';
const MODEL_PREF_STORE_KIND = 'inbound-model-pref';
const DEAD_TARGETS_NAMESPACE = ['system', 'inbound-dead-targets'];
const DEAD_TARGETS_KEY = 'registry';

export interface ChannelMuteEntry {
  mutedAt: number;
  /** Epoch ms when mute expires, or `null` for indefinite mute. */
  expiresAt: number | null;
}

const MUTE_DURATION_RE = /^(\d+)\s*(m|min|mins|minutes?|h|hr|hrs|hours?|d|days?)?$/i;
const MUTE_UNIT_MS: Record<string, number> = {
  m: 60_000,
  h: 3_600_000,
  d: 86_400_000,
};
const MAX_MUTE_DURATION_MS = 30 * 86_400_000; // 30 days cap

export type MuteDurationParse =
  | { kind: 'off' }
  | { kind: 'indefinite' }
  | { kind: 'duration'; durationMs: number }
  | { kind: 'invalid' };

/** Parse `/mute` argument: `off`/`unmute`, `""`/`on` (indefinite), or `30m`/`2h`/`1d`/bare minutes. */
export function parseMuteDuration(raw: string): MuteDurationParse {
  const arg = String(raw ?? '').trim().toLowerCase();
  if (arg === 'off' || arg === 'unmute' || arg === 'disable' || arg === '0') {
    return { kind: 'off' };
  }
  if (!arg || arg === 'on') {
    return { kind: 'indefinite' };
  }
  const m = MUTE_DURATION_RE.exec(arg);
  if (!m) return { kind: 'invalid' };
  const val = Number(m[1]);
  if (!Number.isFinite(val) || val <= 0) return { kind: 'invalid' };
  const unitKey = (m[2] || 'm')[0].toLowerCase();
  const unitMs = MUTE_UNIT_MS[unitKey];
  if (!unitMs) return { kind: 'invalid' };
  return { kind: 'duration', durationMs: Math.min(val * unitMs, MAX_MUTE_DURATION_MS) };
}

/** Human-readable remaining time for a mute entry (`"indefinite"` when `expiresAt` is null). */
export function formatMuteRemaining(expiresAt: number | null, nowMs = Date.now()): string {
  if (expiresAt === null) return 'until you run /mute off';
  const remainingSec = Math.max(0, Math.ceil((expiresAt - nowMs) / 1000));
  if (remainingSec <= 0) return 'expired';
  if (remainingSec >= 86_400) {
    const d = Math.floor(remainingSec / 86_400);
    const h = Math.floor((remainingSec % 86_400) / 3600);
    return h > 0 ? `${d}d ${h}h` : `${d}d`;
  }
  if (remainingSec >= 3600) {
    const h = Math.floor(remainingSec / 3600);
    const m = Math.floor((remainingSec % 3600) / 60);
    return m > 0 ? `${h}h ${m}m` : `${h}h`;
  }
  const m = Math.max(1, Math.ceil(remainingSec / 60));
  return `${m}m`;
}

function hasContextStore(): boolean {
  const cse = (prisma as any)?.contextStoreEntry;
  return Boolean(cse && typeof cse.findUnique === 'function' && typeof cse.upsert === 'function');
}

function muteKey(channel: SlashChannel, externalThreadId: string): string {
  return `${channel}:${String(externalThreadId ?? '').trim()}`.slice(0, 240);
}

export async function getChannelMuteState(
  userId: string,
  channel: SlashChannel,
  externalThreadId: string,
  nowMs = Date.now(),
): Promise<ChannelMuteEntry | null> {
  if (!userId || !externalThreadId || !hasContextStore()) return null;
  try {
    const entry = await storeGet<ChannelMuteEntry>([userId, MUTE_STORE_KIND], muteKey(channel, externalThreadId));
    if (!entry || typeof entry !== 'object' || typeof entry.mutedAt !== 'number') return null;
    if (entry.expiresAt !== null && typeof entry.expiresAt === 'number' && entry.expiresAt <= nowMs) {
      return null;
    }
    return {
      mutedAt: entry.mutedAt,
      expiresAt: typeof entry.expiresAt === 'number' ? entry.expiresAt : null,
    };
  } catch {
    return null; // fail-open so a store hiccup never silences a chat
  }
}

export async function isChannelMuted(
  userId: string,
  channel: SlashChannel,
  externalThreadId: string,
  atMs = Date.now(),
): Promise<boolean> {
  const entry = await getChannelMuteState(userId, channel, externalThreadId, atMs);
  if (!entry) return false;
  return entry.mutedAt <= atMs && (entry.expiresAt === null || atMs < entry.expiresAt);
}

export async function setChannelMute(
  userId: string,
  channel: SlashChannel,
  externalThreadId: string,
  durationMs: number | null,
  nowMs = Date.now(),
): Promise<ChannelMuteEntry> {
  const expiresAt = durationMs !== null ? nowMs + durationMs : null;
  const entry: ChannelMuteEntry = { mutedAt: nowMs, expiresAt };
  if (hasContextStore()) {
    await storePut(
      [userId, MUTE_STORE_KIND],
      muteKey(channel, externalThreadId),
      entry as unknown as Record<string, unknown>,
      durationMs !== null ? { ttlMs: durationMs + 60_000 } : undefined,
    );
  }
  return entry;
}

export async function clearChannelMute(
  userId: string,
  channel: SlashChannel,
  externalThreadId: string,
  nowMs = Date.now(),
): Promise<boolean> {
  if (!hasContextStore()) return false;
  const existing = await getChannelMuteState(userId, channel, externalThreadId, nowMs);
  await storeDelete([userId, MUTE_STORE_KIND], muteKey(channel, externalThreadId)).catch(() => undefined);
  return existing !== null;
}

// ── Preferred home delivery target store (ContextStoreEntry) ─────────────────

export interface ChannelHomeTarget {
  channel: SlashChannel;
  externalThreadId: string;
  threadLabel?: string;
  replyTarget?: ReplyTarget | { channel: 'telegram'; chatId: string; messageThreadId?: number };
  pinnedAt: string;
}

export async function setHomeTarget(args: {
  userId: string;
  channel: SlashChannel;
  externalThreadId: string;
  threadLabel?: string;
  replyTarget?: ChannelHomeTarget['replyTarget'];
}): Promise<ChannelHomeTarget> {
  const record: ChannelHomeTarget = {
    channel: args.channel,
    externalThreadId: args.externalThreadId,
    ...(args.threadLabel ? { threadLabel: args.threadLabel.slice(0, 120) } : {}),
    ...(args.replyTarget ? { replyTarget: args.replyTarget } : {}),
    pinnedAt: new Date().toISOString(),
  };
  if (hasContextStore()) {
    await storePut(
      [args.userId, HOME_STORE_KIND],
      args.channel,
      record as unknown as Record<string, unknown>,
    );
  }
  return record;
}

export async function getHomeTarget(
  userId: string,
  channel: SlashChannel,
): Promise<ChannelHomeTarget | null> {
  if (!userId || !hasContextStore()) return null;
  try {
    const rec = await storeGet<ChannelHomeTarget>([userId, HOME_STORE_KIND], channel);
    if (!rec || typeof rec !== 'object' || typeof rec.externalThreadId !== 'string') return null;
    return rec;
  } catch {
    return null;
  }
}

// ── User inbound model preference store (ContextStoreEntry) ──────────────────

const BUILTIN_MODEL_PICKS = ['glm-5.3', 'deepseek-flash', 'kimi-k3'] as const;
const LEGACY_MODEL_ALIASES: Record<string, string> = {
  'glm-5.2': 'glm-5.3',
  'glm5.3': 'glm-5.3',
  glm: 'glm-5.3',
  'deepseek-v4-pro': 'deepseek-flash',
  'deepseek-v4-flash': 'deepseek-flash',
  deepseek: 'deepseek-flash',
  'kimi-k2.6': 'kimi-k3',
  kimi: 'kimi-k3',
};

export async function getInboundModelPref(userId: string): Promise<string | null> {
  if (!userId || !hasContextStore()) return null;
  try {
    const row = await storeGet<{ model?: string }>([userId, MODEL_PREF_STORE_KIND], 'default');
    return typeof row?.model === 'string' && row.model.trim() ? row.model.trim() : null;
  } catch {
    return null;
  }
}

async function resolveModelPick(pick: string, userId: string): Promise<string | null> {
  const cleaned = String(pick ?? '').trim();
  if (!cleaned) return null;
  const lower = cleaned.toLowerCase();
  if ((BUILTIN_MODEL_PICKS as readonly string[]).includes(lower)) return lower;
  if (LEGACY_MODEL_ALIASES[lower]) return LEGACY_MODEL_ALIASES[lower];
  try {
    const { resolveOneCodingPick } = await import('../coding/coding-data.service');
    const resolved = await resolveOneCodingPick(cleaned, userId);
    if (resolved) return resolved;
  } catch {
    // isolated test without coding-data DB tables
  }
  return null;
}

// ── DeadTargetRegistry ───────────────────────────────────────────────────────

/**
 * Bounded skip window for a dead-target mark. While a mark is fresh
 * (`nowMs - markedAt < DEAD_TARGET_SKIP_WINDOW_MS`) outbound replies skip the
 * send so a permanently dead channel is not hammered on every reply. Once the
 * window expires the mark is purged and the next reply probes a real send:
 * success clears the record, a dead-classified failure re-marks it fresh.
 */
export const DEAD_TARGET_SKIP_WINDOW_MS = 30 * 60_000; // 30 minutes

export type DeadDeliveryErrorKind = 'forbidden' | 'not_found' | 'deactivated';

export interface DeadTargetRecord {
  platform: string;
  targetId: string;
  kind: DeadDeliveryErrorKind;
  reason: string;
  markedAt: number;
}

// Thread- or message-level errors that adapters self-heal without killing the whole chat.
const NON_FATAL_SCOPE_RE =
  /message to reply not found|message_thread_id|message to edit not found|message not found|message_not_found|thread_not_found|reply message not found|unknown message/i;

// Transient errors that must NEVER mark a target dead.
const TRANSIENT_ERROR_RE =
  /\b(?:429|500|502|503|504)\b|rate.?limit|too many requests|flood|etimedout|econnreset|econnrefused|timeout|temporarily unavailable/i;

const FORBIDDEN_DEAD_RE =
  /\b403\b|bot was blocked by the user|bot was kicked|forbidden|have no rights to send|cannot send messages to this user|\b50007\b|\b50001\b|missing access|not_in_channel|cannot_dm_bot|user has opted out|recipient phone number not in allowed list/i;

const DEACTIVATED_DEAD_RE =
  /user is deactivated|group chat was deactivated|account_inactive|user_disabled|is_archived|channel is archived|account has been locked/i;

const CHAT_NOT_FOUND_DEAD_RE =
  /chat not found|channel_not_found|unknown channel|\b10003\b|peer_id_invalid|chat_id_invalid|user not found|no such channel/i;

/**
 * Classify a delivery error string or Error object.
 * Returns a permanent dead-target category ONLY for whole-chat permanent deaths
 * (403 blocked/kicked, chat-not-found, deactivated/archived channel), and `null`
 * for transient errors or message/thread-level misses.
 */
export function classifyDeadDeliveryError(err: unknown): DeadDeliveryErrorKind | null {
  if (!err) return null;
  let text = '';
  if (typeof err === 'string') {
    text = err;
  } else if (typeof err === 'object') {
    const obj = err as any;
    const status = obj?.response?.status ?? obj?.status;
    const data = obj?.response?.data;
    const parts = [
      status != null ? String(status) : '',
      typeof data === 'string' ? data : data ? JSON.stringify(data) : '',
      typeof obj?.message === 'string' ? obj.message : '',
      typeof obj?.error === 'string' ? obj.error : '',
    ].filter(Boolean);
    text = parts.join(' ');
  } else {
    text = String(err);
  }
  const normalized = text.trim();
  if (!normalized) return null;
  if (TRANSIENT_ERROR_RE.test(normalized)) return null;
  if (NON_FATAL_SCOPE_RE.test(normalized)) return null;
  if (DEACTIVATED_DEAD_RE.test(normalized)) return 'deactivated';
  if (FORBIDDEN_DEAD_RE.test(normalized)) return 'forbidden';
  if (CHAT_NOT_FOUND_DEAD_RE.test(normalized)) return 'not_found';
  return null;
}

function normalizeDeadKey(platform: string, targetId: string): string {
  return `${String(platform ?? '').trim().toLowerCase()}:${String(targetId ?? '').trim()}`;
}

export class DeadTargetRegistry {
  private readonly dead = new Map<string, DeadTargetRecord>();
  private hydrated = false;

  /** A mark only suppresses sends while it is fresh; stale marks must not blackhole a target. */
  private isFresh(rec: DeadTargetRecord, nowMs: number): boolean {
    const markedAt = Number(rec.markedAt);
    if (!Number.isFinite(markedAt)) return false; // unstamped legacy mark: treat as expired (probe)
    return nowMs - markedAt < DEAD_TARGET_SKIP_WINDOW_MS;
  }

  private pruneIfExpired(key: string, nowMs: number): DeadTargetRecord | null {
    const rec = this.dead.get(key);
    if (!rec) return null;
    if (this.isFresh(rec, nowMs)) return rec;
    this.dead.delete(key);
    logger.info(`dead-targets: skip window expired for ${key} — next reply will probe delivery`);
    void this.persistBestEffort();
    return null;
  }

  /** Drop every mark whose skip window has expired. Returns how many were purged. */
  purgeExpired(nowMs = Date.now()): number {
    let purged = 0;
    for (const [key, rec] of [...this.dead.entries()]) {
      if (this.isFresh(rec, nowMs)) continue;
      this.dead.delete(key);
      purged += 1;
    }
    if (purged > 0) {
      logger.info(`dead-targets: purged ${purged} expired mark(s) — next reply will probe delivery`);
      void this.persistBestEffort();
    }
    return purged;
  }

  private async persistBestEffort(): Promise<void> {
    if (!hasContextStore()) return;
    try {
      const payload: Record<string, DeadTargetRecord> = {};
      for (const [k, v] of this.dead.entries()) {
        payload[k] = v;
      }
      await storePut(DEAD_TARGETS_NAMESPACE, DEAD_TARGETS_KEY, { entries: payload });
    } catch {
      // best-effort: keep in-memory state
    }
  }

  /** Hydrate from durable ContextStoreEntry once (best-effort, fail-open). */
  async hydrate(): Promise<void> {
    if (this.hydrated) return;
    this.hydrated = true;
    if (!hasContextStore()) return;
    try {
      const stored = await storeGet<{ entries?: Record<string, DeadTargetRecord> }>(
        DEAD_TARGETS_NAMESPACE,
        DEAD_TARGETS_KEY,
      );
      if (stored?.entries && typeof stored.entries === 'object') {
        const nowMs = Date.now();
        for (const [k, v] of Object.entries(stored.entries)) {
          if (v && typeof v === 'object' && typeof v.platform === 'string' && typeof v.targetId === 'string') {
            const markedAt = typeof v.markedAt === 'number' && Number.isFinite(v.markedAt) ? v.markedAt : 0;
            const rec: DeadTargetRecord = {
              platform: v.platform,
              targetId: v.targetId,
              kind: v.kind ?? 'forbidden',
              reason: typeof v.reason === 'string' ? v.reason : '',
              markedAt,
            };
            // A persisted mark past its skip window is stale: never hydrate it,
            // so an expired dead target is probed on the first reply after a restart.
            if (!this.dead.has(k) && this.isFresh(rec, nowMs)) this.dead.set(k, rec);
          }
        }
      }
    } catch {
      // fail-open
    }
  }

  markDeadTarget(
    platform: string,
    targetId: string,
    reason: string,
    kind: DeadDeliveryErrorKind = classifyDeadDeliveryError(reason) ?? 'forbidden',
    nowMs = Date.now(),
  ): boolean {
    if (!platform || !targetId) return false;
    const key = normalizeDeadKey(platform, targetId);
    const existed = this.dead.has(key);
    this.dead.set(key, {
      platform: String(platform).trim().toLowerCase(),
      targetId: String(targetId).trim(),
      kind,
      reason: String(reason ?? '').slice(0, 200),
      markedAt: nowMs,
    });
    if (!existed) {
      logger.info(`dead-targets: marked ${key} unreachable (${kind}: ${String(reason).slice(0, 120)})`);
    }
    void this.persistBestEffort();
    return !existed;
  }

  isDeadTarget(platform: string, targetId: string | null | undefined, nowMs = Date.now()): boolean {
    if (!platform || !targetId) return false;
    return this.pruneIfExpired(normalizeDeadKey(platform, targetId), nowMs) !== null;
  }

  getDeadTarget(platform: string, targetId: string | null | undefined, nowMs = Date.now()): DeadTargetRecord | null {
    if (!platform || !targetId) return null;
    return this.pruneIfExpired(normalizeDeadKey(platform, targetId), nowMs);
  }

  /**
   * Raw record lookup WITHOUT expiry pruning — lets the reply path remember
   * what kind of death a target was marked with before it probes a send
   * after the skip window expires.
   */
  peekDeadTarget(platform: string, targetId: string | null | undefined): DeadTargetRecord | null {
    if (!platform || !targetId) return null;
    return this.dead.get(normalizeDeadKey(platform, targetId)) ?? null;
  }

  clearDeadTarget(platform: string, targetId: string | null | undefined): boolean {
    if (!platform || !targetId) return false;
    const key = normalizeDeadKey(platform, targetId);
    if (!this.dead.delete(key)) return false;
    logger.info(`dead-targets: cleared ${key} after successful delivery`);
    void this.persistBestEffort();
    return true;
  }

  list(nowMs = Date.now()): DeadTargetRecord[] {
    return [...this.dead.values()].filter((rec) => this.isFresh(rec, nowMs));
  }

  clearAll(): void {
    this.dead.clear();
    this.hydrated = false;
  }
}

const defaultDeadTargetRegistry = new DeadTargetRegistry();

export function markDeadTarget(
  platform: string,
  targetId: string,
  reason: string,
  kind?: DeadDeliveryErrorKind,
  nowMs?: number,
): boolean {
  return defaultDeadTargetRegistry.markDeadTarget(platform, targetId, reason, kind, nowMs);
}

export function isDeadTarget(platform: string, targetId: string | null | undefined, nowMs?: number): boolean {
  return defaultDeadTargetRegistry.isDeadTarget(platform, targetId, nowMs);
}

export function getDeadTarget(platform: string, targetId: string | null | undefined, nowMs?: number): DeadTargetRecord | null {
  return defaultDeadTargetRegistry.getDeadTarget(platform, targetId, nowMs);
}

export function peekDeadTarget(platform: string, targetId: string | null | undefined): DeadTargetRecord | null {
  return defaultDeadTargetRegistry.peekDeadTarget(platform, targetId);
}

export function clearDeadTarget(platform: string, targetId: string | null | undefined): boolean {
  return defaultDeadTargetRegistry.clearDeadTarget(platform, targetId);
}

export function listDeadTargets(nowMs?: number): DeadTargetRecord[] {
  return defaultDeadTargetRegistry.list(nowMs);
}

export function resetDeadTargetRegistryForTests(): void {
  defaultDeadTargetRegistry.clearAll();
}

/** Canonical delivery target identifier for a `ReplyTarget` (used with DeadTargetRegistry). */
export function deadTargetIdOfReplyTarget(target: ReplyTarget): string {
  switch (target.channel) {
    case 'slack': return target.channelId;
    case 'discord': return target.channelId;
    case 'whatsapp': return target.to;
    case 'email': return target.to;
    case 'imessage': return target.chatGuid || target.to;
    case 'signal': return target.groupId || target.recipient;
    case 'matrix': return target.roomId;
    case 'homeassistant': return target.conversationId;
    default: return '';
  }
}

// ── Cross-channel command execution ──────────────────────────────────────────

export interface SlashCommandContext {
  userId: string;
  channel: SlashChannel;
  externalThreadId: string;
  threadLabel?: string;
  replyTarget?: ChannelHomeTarget['replyTarget'];
  nowMs?: number;
}

export interface SlashCommandDeps {
  branchChatFromMessage?: (input: { userId: string; chatId: string; messageId: string }) => Promise<{ id: string; title: string }>;
  createChat?: (input: { userId: string; title: string }) => Promise<{ id: string; title?: string }>;
  cancelActiveRun?: (chatId: string) => Promise<{ stopped: boolean; kind?: 'coding' | 'chat' }>;
  resolveModelPick?: (pick: string, userId: string) => Promise<string | null>;
}

export interface SlashCommandResult {
  handled: true;
  command: SlashCommandName;
  reply: string;
  chatId?: string;
}

function shortRef(id: string): string {
  return String(id ?? '').slice(0, 8);
}

async function lookupBoundChat(
  userId: string,
  channel: SlashChannel,
  externalThreadId: string,
): Promise<{ id: string; title: string; ghostMode: boolean; archivedAt: Date | null } | null> {
  if (typeof (prisma as any)?.inboundThread?.findUnique !== 'function') return null;
  const thread = await prisma.inboundThread
    .findUnique({
      where: { userId_channel_externalThreadId: { userId, channel, externalThreadId } },
      select: { chatId: true },
    })
    .catch(() => null);
  if (!thread?.chatId) return null;
  const chat = await prisma.crossModelChat
    .findUnique({
      where: { id: thread.chatId },
      select: { id: true, userId: true, title: true, ghostMode: true, archivedAt: true },
    })
    .catch(() => null);
  if (!chat || chat.userId !== userId || chat.archivedAt) return null;
  return {
    id: chat.id,
    title: String(chat.title || 'Untitled chat'),
    ghostMode: Boolean(chat.ghostMode),
    archivedAt: chat.archivedAt ?? null,
  };
}

async function bindThreadToChat(
  userId: string,
  channel: SlashChannel,
  externalThreadId: string,
  chatId: string,
  now: Date,
): Promise<void> {
  if (typeof (prisma as any)?.inboundThread?.upsert !== 'function') return;
  await prisma.inboundThread.upsert({
    where: { userId_channel_externalThreadId: { userId, channel, externalThreadId } },
    create: { userId, channel, externalThreadId, chatId, lastInboundAt: now },
    update: { chatId, lastInboundAt: now },
  });
}

async function defaultCancelActiveRun(chatId: string): Promise<{ stopped: boolean; kind?: 'coding' | 'chat' }> {
  let stopped = false;
  let kind: 'coding' | 'chat' | undefined;

  // 1. Check coding session active run (Redis cancel key + local cancel flag).
  try {
    const { isRunActive, cancelRun } = await import('../coding/live-runs');
    const { requestRunCancel, isSessionRunLocked } = await import('../coding/session-run-lock');
    const localCodingActive = isRunActive(chatId);
    const lockedCoding = await isSessionRunLocked(chatId).catch(() => false);
    const dbActive = typeof (prisma as any)?.agentRun?.findFirst === 'function'
      ? await (prisma as any).agentRun.findFirst({
          where: { sessionId: chatId, status: { in: ['running', 'queued'] } },
          select: { id: true },
        }).catch(() => null)
      : null;

    if (localCodingActive || lockedCoding || dbActive) {
      cancelRun(chatId);
      await requestRunCancel(chatId, { runId: dbActive?.id ?? null, actorChatId: null }).catch(() => undefined);
      stopped = true;
      kind = 'coding';
    }

    // 2. Also check plain chat-agent run key (`chat:<chatId>`).
    const { chatRunKey } = await import('../chat-agent/chat-agent.service');
    const plainKey = chatRunKey(chatId);
    if (isRunActive(plainKey)) {
      cancelRun(plainKey);
      stopped = true;
      kind = kind ?? 'chat';
    }
  } catch (err: any) {
    logger.warn(`slash /stop: cancel check failed for chat ${shortRef(chatId)}: ${err?.message ?? err}`);
  }

  return { stopped, ...(kind ? { kind } : {}) };
}

/**
 * Execute a parsed cross-channel slash command for a verified owner.
 * Returns a clean, conversational human-facing reply (no raw UUID dumps).
 */
export async function executeInboundSlashCommand(
  ctx: SlashCommandContext,
  parsed: ParsedSlashCommand,
  deps: SlashCommandDeps = {},
): Promise<SlashCommandResult> {
  const nowMs = ctx.nowMs ?? Date.now();
  const now = new Date(nowMs);

  switch (parsed.name) {
    case 'resume': {
      const query = parsed.args.trim();
      const allChats: Array<{ id: string; title: string; ghostMode?: boolean; archivedAt?: Date | null; updatedAt?: Date }> =
        typeof (prisma as any)?.crossModelChat?.findMany === 'function'
          ? await prisma.crossModelChat
              .findMany({
                where: { userId: ctx.userId, archivedAt: null, ghostMode: false },
                orderBy: { updatedAt: 'desc' },
                take: 40,
                select: { id: true, title: true, ghostMode: true, archivedAt: true, updatedAt: true },
              })
              .catch(() => [])
          : [];

      const eligible = allChats.filter((c) => !c.archivedAt && !c.ghostMode);
      if (!query) {
        if (!eligible.length) {
          return { handled: true, command: 'resume', reply: 'No active chats found to resume yet — send any message to start one.' };
        }
        const top = eligible.slice(0, 5);
        const lines = top.map((c, idx) => `${idx + 1}. ${c.title || 'Untitled chat'} (ref: ${shortRef(c.id)})`);
        return {
          handled: true,
          command: 'resume',
          reply: `Recent chats:\n${lines.join('\n')}\n\nSend /resume <ref or title> to switch this thread.`,
        };
      }

      const lower = query.toLowerCase();
      // Exact ID, prefix >= 6 chars, 1-based index into recent list, or title substring.
      let picked = eligible.find((c) => c.id.toLowerCase() === lower);
      if (!picked && lower.length >= 6) {
        const prefixMatches = eligible.filter((c) => c.id.toLowerCase().startsWith(lower));
        if (prefixMatches.length === 1) picked = prefixMatches[0];
      }
      if (!picked && /^\d+$/.test(lower)) {
        const idx = Number(lower) - 1;
        if (idx >= 0 && idx < eligible.length) picked = eligible[idx];
      }
      if (!picked) {
        picked = eligible.find((c) => String(c.title ?? '').toLowerCase().includes(lower));
      }

      if (!picked) {
        return {
          handled: true,
          command: 'resume',
          reply: `Couldn't find an active chat matching "${query}". Send /resume with no arguments to list recent chats.`,
        };
      }

      await bindThreadToChat(ctx.userId, ctx.channel, ctx.externalThreadId, picked.id, now);
      return {
        handled: true,
        command: 'resume',
        chatId: picked.id,
        reply: `Resumed "${picked.title || 'Untitled chat'}" (ref: ${shortRef(picked.id)}). Your next messages here will continue that conversation.`,
      };
    }

    case 'branch': {
      const bound = await lookupBoundChat(ctx.userId, ctx.channel, ctx.externalThreadId);
      if (!bound) {
        return {
          handled: true,
          command: 'branch',
          reply: 'This thread is not linked to a chat yet. Send a message first (or use /resume) before branching.',
        };
      }
      if (bound.ghostMode) {
        return {
          handled: true,
          command: 'branch',
          reply: 'Ghost chats cannot be branched from external messaging threads.',
        };
      }

      const requestedTitle = parsed.args.replace(/\u0000/g, '').replace(/\s+/g, ' ').trim().slice(0, 80);

      // Find the latest message in the bound chat to branch from.
      const latestMsg =
        typeof (prisma as any)?.crossModelMessage?.findFirst === 'function'
          ? await prisma.crossModelMessage
              .findFirst({
                where: { chatId: bound.id },
                orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
                select: { id: true },
              })
              .catch(() => null)
          : null;

      let branched: { id: string; title: string };
      try {
        if (latestMsg?.id) {
          const branchFn = deps.branchChatFromMessage ?? (await import('../message-actions/message-actions.service')).branchChatFromMessage;
          branched = await branchFn({ userId: ctx.userId, chatId: bound.id, messageId: latestMsg.id });
        } else {
          const createFn = deps.createChat ?? (await import('../platform/platform.service')).createChat;
          const fallbackTitle = requestedTitle || `${bound.title} (branch)`;
          const created = await createFn({ userId: ctx.userId, title: fallbackTitle });
          branched = { id: created.id, title: created.title || fallbackTitle };
        }
      } catch (err: any) {
        logger.warn(`slash /branch failed for chat ${shortRef(bound.id)}: ${err?.message ?? err}`);
        return {
          handled: true,
          command: 'branch',
          reply: 'Could not branch this conversation right now. Please try again in a moment.',
        };
      }

      let finalTitle = branched.title;
      if (requestedTitle && requestedTitle !== branched.title) {
        finalTitle = requestedTitle;
        if (typeof (prisma as any)?.crossModelChat?.update === 'function') {
          await prisma.crossModelChat
            .update({ where: { id: branched.id }, data: { title: requestedTitle } })
            .catch(() => undefined);
        }
      }

      await bindThreadToChat(ctx.userId, ctx.channel, ctx.externalThreadId, branched.id, now);
      return {
        handled: true,
        command: 'branch',
        chatId: branched.id,
        reply: `Branched into "${finalTitle}" (ref: ${shortRef(branched.id)}). This thread now points to the new branch while "${bound.title}" stays preserved.`,
      };
    }

    case 'stop': {
      const bound = await lookupBoundChat(ctx.userId, ctx.channel, ctx.externalThreadId);
      if (!bound) {
        return {
          handled: true,
          command: 'stop',
          reply: 'Nothing to stop — this thread has no active chat yet.',
        };
      }
      const cancelFn = deps.cancelActiveRun ?? defaultCancelActiveRun;
      const res = await cancelFn(bound.id);
      if (res.stopped) {
        return {
          handled: true,
          command: 'stop',
          chatId: bound.id,
          reply: `Stopping the active run in "${bound.title}".`,
        };
      }
      return {
        handled: true,
        command: 'stop',
        chatId: bound.id,
        reply: `"${bound.title}" has no active run right now — it is already idle.`,
      };
    }

    case 'mute': {
      const parsedDur = parseMuteDuration(parsed.args);
      if (parsedDur.kind === 'invalid') {
        return {
          handled: true,
          command: 'mute',
          reply: 'Usage: /mute [30m|2h|1d|off] (or bare /mute to toggle).',
        };
      }
      if (parsedDur.kind === 'off') {
        const wasMuted = await clearChannelMute(ctx.userId, ctx.channel, ctx.externalThreadId, nowMs);
        return {
          handled: true,
          command: 'mute',
          reply: wasMuted
            ? 'Unmuted this thread — I will respond to messages here again.'
            : 'This thread is already unmuted.',
        };
      }
      // Bare `/mute` while already muted acts as a quick toggle off.
      if (!parsed.args.trim()) {
        const live = await getChannelMuteState(ctx.userId, ctx.channel, ctx.externalThreadId, nowMs);
        if (live) {
          await clearChannelMute(ctx.userId, ctx.channel, ctx.externalThreadId, nowMs);
          return {
            handled: true,
            command: 'mute',
            reply: 'Unmuted this thread — I will respond to messages here again.',
          };
        }
      }
      const durationMs = parsedDur.kind === 'duration' ? parsedDur.durationMs : null;
      const entry = await setChannelMute(ctx.userId, ctx.channel, ctx.externalThreadId, durationMs, nowMs);
      const remaining = formatMuteRemaining(entry.expiresAt, nowMs);
      return {
        handled: true,
        command: 'mute',
        reply: `Muted this thread (${remaining}). Ordinary messages here will be ignored at zero token cost; send /mute off anytime to resume.`,
      };
    }

    case 'model': {
      const pick = parsed.args.trim();
      const bound = await lookupBoundChat(ctx.userId, ctx.channel, ctx.externalThreadId);
      if (!pick) {
        const pref = await getInboundModelPref(ctx.userId);
        const current = pref ?? 'default (auto / workspace setting)';
        return {
          handled: true,
          command: 'model',
          ...(bound ? { chatId: bound.id } : {}),
          reply: `Current model preference: ${current}. Available built-in picks: ${BUILTIN_MODEL_PICKS.join(', ')}. Use /model <pick> to switch.`,
        };
      }

      if (pick.toLowerCase() === 'default' || pick.toLowerCase() === 'auto' || pick.toLowerCase() === 'reset') {
        if (hasContextStore()) {
          await storeDelete([ctx.userId, MODEL_PREF_STORE_KIND], 'default').catch(() => undefined);
        }
        return {
          handled: true,
          command: 'model',
          ...(bound ? { chatId: bound.id } : {}),
          reply: 'Model preference reset to workspace default.',
        };
      }

      const resolver = deps.resolveModelPick ?? resolveModelPick;
      const resolved = await resolver(pick, ctx.userId);
      if (!resolved) {
        return {
          handled: true,
          command: 'model',
          ...(bound ? { chatId: bound.id } : {}),
          reply: `Unknown model "${pick}". Try one of: ${BUILTIN_MODEL_PICKS.join(', ')} (or a configured endpoint label:model).`,
        };
      }

      if (hasContextStore()) {
        await storePut([ctx.userId, MODEL_PREF_STORE_KIND], 'default', { model: resolved, updatedAt: now.toISOString() });
      }
      // Best-effort update of bound coding session without touching crossmodel_chats.@updatedAt.
      if (bound && typeof (prisma as any)?.$executeRaw === 'function') {
        await (prisma as any).$executeRaw`UPDATE coding_sessions SET model = ${resolved} WHERE id = ${bound.id}`.catch(() => undefined);
      }

      return {
        handled: true,
        command: 'model',
        ...(bound ? { chatId: bound.id } : {}),
        reply: `Model preference set to ${resolved}${bound ? ` (applied to "${bound.title}")` : ''}.`,
      };
    }

    case 'sethome': {
      await setHomeTarget({
        userId: ctx.userId,
        channel: ctx.channel,
        externalThreadId: ctx.externalThreadId,
        threadLabel: ctx.threadLabel,
        replyTarget: ctx.replyTarget,
      });
      return {
        handled: true,
        command: 'sethome',
        reply: `Pinned this ${ctx.channel} thread${ctx.threadLabel ? ` (${ctx.threadLabel})` : ''} as your preferred home delivery target.`,
      };
    }

    case 'status': {
      const [bound, mute, home, modelPref] = await Promise.all([
        lookupBoundChat(ctx.userId, ctx.channel, ctx.externalThreadId),
        getChannelMuteState(ctx.userId, ctx.channel, ctx.externalThreadId, nowMs),
        getHomeTarget(ctx.userId, ctx.channel),
        getInboundModelPref(ctx.userId),
      ]);
      const isHome = home?.externalThreadId === ctx.externalThreadId;
      const lines = [
        `Chat: ${bound ? `"${bound.title}" (ref: ${shortRef(bound.id)})` : 'none yet'}`,
        `Mute: ${mute ? `muted (${formatMuteRemaining(mute.expiresAt, nowMs)})` : 'off'}`,
        `Model: ${modelPref ?? 'workspace default'}`,
        `Home target: ${isHome ? 'this thread' : home ? (home.threadLabel || 'another thread') : 'not set'}`,
      ];
      return {
        handled: true,
        command: 'status',
        ...(bound ? { chatId: bound.id } : {}),
        reply: lines.join('\n'),
      };
    }
  }
}

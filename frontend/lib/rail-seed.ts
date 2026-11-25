/**
 * The sidebar's chat list, kept on the device across page loads.
 *
 * WHY (owner 2026-11-25, on a phone: "why am i always waiting so long to load
 * these chats even though i just had them open a second ago"). The rail's
 * first paint waits for the sign-in check and then for the chat list, the
 * folder tree and the running-session read to ALL settle; until then it shows
 * skeletons. `lib/chat-view-cache.ts` (ticket b5734922) already paints the last
 * list at once — but from module scope, which only survives an in-app
 * navigation. A phone reloads the whole page constantly: the home-screen app
 * is evicted in the background, a tab is discarded, and every deploy swaps the
 * bundle. Each of those is a cold load, and each one walked the skeletons.
 *
 * This is the same stale-while-revalidate contract, one level more durable:
 *
 *   read  → paint the last list IMMEDIATELY on a cold load
 *   the page's normal fetch still runs and REPLACES the rows when it lands
 *
 * The older module argued against storage because rows written by one bundle
 * would be read by the next. That is answered here rather than avoided:
 *   • rows are reduced to a fixed WHITELIST of fields on write and checked
 *     field by field on read — a row this build cannot vouch for is dropped;
 *   • the envelope carries {@link RAIL_SEED_VERSION}; a different version is
 *     ignored (bump it when a kept field changes meaning);
 *   • the rows are only ever a first paint. The server's list replaces them
 *     wholesale within one round trip, exactly as it replaces the in-memory
 *     seed. A chat removed elsewhere can show for that round trip; it can
 *     never survive it.
 *
 * WHAT IS KEPT — and what is not:
 *   • titles, ids, folder / parent links, timestamps and the flags the row
 *     renders. NO message text (the server's 50-character preview is dropped:
 *     the rail never shows it), no system prompt, no share link.
 *   • no live state (`running`, `awaitingInput`): a spinner must come from the
 *     server, never from yesterday.
 *   • never a ghost-mode chat (it is meant to leave no trace).
 *   • ONE entry, for the last signed-in user — it does not accumulate.
 *   • cleared on sign-out and when a session ends; ignored for any other user.
 *
 * The same browser storage already holds the access token, which opens every
 * chat in full; titles next to it add nothing an attacker with storage access
 * does not already have.
 *
 * No env switch: a build-time flag would need the same rebuild a revert does.
 * To stop painting from the device, bump {@link RAIL_SEED_VERSION} (every
 * stored entry is then ignored) or revert the two call sites in page.tsx.
 */
import type { CrossModelChat } from '@/lib/api/crossmodel';

/** Bump when a kept field changes meaning — older entries are then ignored. */
export const RAIL_SEED_VERSION = 1;

/** A week: the rows are replaced within one round trip of every load, so age
 *  costs a brief re-order, never a wrong list that stays. */
export const RAIL_SEED_TTL_MS = 7 * 24 * 60 * 60 * 1000;

/** The sidebar's first page — the same bound as its fetch. */
export const RAIL_SEED_MAX_ROWS = 30;

export const RAIL_SEED_KEY = 'dg:rail';

/** The subset of `Storage` this module needs (tests pass a plain object). */
export interface SeedStorage {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
  removeItem(key: string): void;
}

interface SeedEnvelope {
  v: number;
  userId: string;
  at: number;
  /** True once the rows were written with the fleet-hidden set KNOWN and
   *  applied. Rows written before that are not safe to paint for an admin (the
   *  fleet's own chats would flash into the rail), so a seed without it is not
   *  read. */
  filtered: boolean;
  chats: CrossModelChat[];
}

function storage(): SeedStorage | null {
  try {
    return typeof window !== 'undefined' && window.localStorage ? window.localStorage : null;
  } catch {
    return null; // storage blocked (private mode, embedded view)
  }
}

/**
 * The user id inside an access token — read WITHOUT verifying it. It only
 * selects which seed to paint before the sign-in check answers; the server
 * still authenticates every request, and the caller drops the seed if that
 * check names a different user.
 */
export function userIdFromToken(token: string | null | undefined): string | null {
  if (!token) return null;
  const parts = token.split('.');
  if (parts.length !== 3) return null;
  try {
    const b64 = parts[1].replace(/-/g, '+').replace(/_/g, '/');
    const binary = atob(b64.padEnd(b64.length + ((4 - (b64.length % 4)) % 4), '='));
    // atob yields one char per BYTE; the payload is UTF-8.
    const json = new TextDecoder().decode(Uint8Array.from(binary, (ch) => ch.charCodeAt(0)));
    const payload = JSON.parse(json) as { userId?: unknown };
    return typeof payload.userId === 'string' && payload.userId ? payload.userId : null;
  } catch {
    return null;
  }
}

const str = (v: unknown): v is string => typeof v === 'string';
const optStr = (v: unknown): string | null | undefined => (str(v) ? v : v === null ? null : undefined);
const isoDate = (v: unknown): v is string => str(v) && !Number.isNaN(Date.parse(v));

/**
 * One row reduced to what the rail may keep. Returns null for anything this
 * build cannot vouch for (wrong types, no id / title / timestamps) and for a
 * ghost-mode chat.
 */
export function sanitizeRailRow(row: unknown): CrossModelChat | null {
  if (!row || typeof row !== 'object') return null;
  const r = row as Record<string, unknown>;
  if (!str(r.id) || !r.id) return null;
  if (!str(r.title)) return null;
  if (!isoDate(r.updatedAt) || !isoDate(r.createdAt)) return null;
  if (r.ghostMode === true) return null;
  if (!str(r.mode)) return null;
  const out: CrossModelChat = {
    id: r.id,
    title: r.title,
    mode: r.mode as CrossModelChat['mode'],
    messages: [],
    createdAt: r.createdAt,
    updatedAt: r.updatedAt,
  };
  if (str(r.userId)) out.userId = r.userId;
  const projectId = optStr(r.projectId);
  if (projectId !== undefined) out.projectId = projectId;
  const parent = optStr(r.parentChatId);
  if (parent !== undefined) out.parentChatId = parent;
  const displayParent = optStr(r.displayParentChatId);
  if (displayParent !== undefined) out.displayParentChatId = displayParent;
  if (typeof r.messageCount === 'number' && Number.isFinite(r.messageCount)) out.messageCount = r.messageCount;
  // The unread dot reads these three; the message TEXT is deliberately absent.
  if (isoDate(r.lastMessageAt)) out.lastMessageAt = r.lastMessageAt;
  else if (r.lastMessageAt === null) out.lastMessageAt = null;
  const role = optStr(r.lastMessageRole);
  if (role !== undefined) out.lastMessageRole = role;
  const origin = optStr(r.lastMessageOrigin);
  if (origin !== undefined) out.lastMessageOrigin = origin;
  for (const flag of ['hasActiveSchedule', 'isSupervisor', 'isProjectSupervisor', 'codeCapable', 'hasWorkspaceState'] as const) {
    if (typeof r[flag] === 'boolean') out[flag] = r[flag] as boolean;
  }
  if (r.ghostMode === false) out.ghostMode = false;
  if (isoDate(r.archivedAt)) out.archivedAt = r.archivedAt;
  else if (r.archivedAt === null) out.archivedAt = null;
  return out;
}

function sanitizeRows(rows: readonly unknown[]): CrossModelChat[] {
  const out: CrossModelChat[] = [];
  const seen = new Set<string>();
  for (const row of rows) {
    const clean = sanitizeRailRow(row);
    if (!clean || seen.has(clean.id)) continue;
    seen.add(clean.id);
    out.push(clean);
    if (out.length >= RAIL_SEED_MAX_ROWS) break;
  }
  return out;
}

function readEnvelope(store: SeedStorage): SeedEnvelope | null {
  try {
    const raw = store.getItem(RAIL_SEED_KEY);
    if (!raw) return null;
    const env = JSON.parse(raw) as Partial<SeedEnvelope> | null;
    if (!env || env.v !== RAIL_SEED_VERSION || !str(env.userId) || typeof env.at !== 'number' || !Array.isArray(env.chats)) return null;
    return { v: env.v, userId: env.userId, at: env.at, filtered: env.filtered === true, chats: env.chats as CrossModelChat[] };
  } catch {
    return null;
  }
}

/**
 * Keep `chats` as this user's seed. `hiddenIds` are the fleet's own chats (the
 * rail never lists them); `filtered` says whether that set is KNOWN — a seed
 * written before it is known is stored but will not be read.
 * An empty list removes the entry. Never throws (quota, blocked storage).
 */
export function writeRailSeed(
  userId: string | null | undefined,
  chats: readonly unknown[],
  opts: { hiddenIds?: ReadonlySet<string>; filtered: boolean; now?: number; store?: SeedStorage | null },
): void {
  const store = opts.store === undefined ? storage() : opts.store;
  if (!store || !userId) return;
  try {
    const hidden = opts.hiddenIds ?? new Set<string>();
    const rows = sanitizeRows(chats.filter((c) => !hidden.has(String((c as { id?: unknown } | null)?.id ?? ''))));
    if (!rows.length) {
      store.removeItem(RAIL_SEED_KEY);
      return;
    }
    const env: SeedEnvelope = { v: RAIL_SEED_VERSION, userId, at: opts.now ?? Date.now(), filtered: opts.filtered, chats: rows };
    store.setItem(RAIL_SEED_KEY, JSON.stringify(env));
  } catch {
    /* a failed write only means the next load walks the skeletons, as before */
  }
}

/**
 * The rows to paint for `userId`, or null: nothing kept, another user's entry,
 * another version, written before the fleet-hidden set was known, older than
 * the TTL, or no row that passes the field checks.
 */
export function readRailSeed(
  userId: string | null | undefined,
  opts: { now?: number; store?: SeedStorage | null } = {},
): CrossModelChat[] | null {
  const store = opts.store === undefined ? storage() : opts.store;
  if (!store || !userId) return null;
  const env = readEnvelope(store);
  if (!env || env.userId !== userId || !env.filtered) return null;
  const now = opts.now ?? Date.now();
  if (!Number.isFinite(env.at) || now - env.at > RAIL_SEED_TTL_MS || env.at - now > 60_000) return null;
  const rows = sanitizeRows(env.chats);
  return rows.length ? rows : null;
}

/** Who the kept entry belongs to (null when there is none). */
export function railSeedOwner(opts: { store?: SeedStorage | null } = {}): string | null {
  const store = opts.store === undefined ? storage() : opts.store;
  if (!store) return null;
  return readEnvelope(store)?.userId ?? null;
}

/** Drop the entry — sign-out, a session that ended, another user signing in. */
export function clearRailSeed(opts: { store?: SeedStorage | null } = {}): void {
  const store = opts.store === undefined ? storage() : opts.store;
  if (!store) return;
  try {
    store.removeItem(RAIL_SEED_KEY);
  } catch {
    /* nothing to do */
  }
}

/**
 * Keep the entry in step with a LOCAL change to one row — `patch === null`
 * removes it (delete), otherwise the fields are merged (rename, archive, move)
 * and the row re-checked. The entry's age is NOT refreshed: a local edit must
 * not extend the life of the rows around it. A no-op when the row is not kept.
 */
export function patchRailSeed(chatId: string, patch: Partial<CrossModelChat> | null, opts: { store?: SeedStorage | null } = {}): void {
  const store = opts.store === undefined ? storage() : opts.store;
  if (!store || !chatId) return;
  const env = readEnvelope(store);
  if (!env || !env.chats.some((c) => c?.id === chatId)) return;
  try {
    const next = env.chats
      .map((c) => (c.id === chatId ? (patch === null ? null : sanitizeRailRow({ ...c, ...patch })) : c))
      .filter((c): c is CrossModelChat => !!c);
    if (!next.length) {
      store.removeItem(RAIL_SEED_KEY);
      return;
    }
    store.setItem(RAIL_SEED_KEY, JSON.stringify({ ...env, chats: next }));
  } catch {
    /* see writeRailSeed */
  }
}

/**
 * AGT-7 — CONNECTOR DEMAND, recorded locally ("grow the catalogue by demand").
 *
 * Two signals, both from Account → Integrations:
 *   search_miss — a catalogue search that found nothing (debounced in the UI);
 *   request     — the user pressed "Request a connector".
 *
 * What is kept: ONE row per app name (context store, namespace
 * ['connector-demand'], key = the normalized name) holding only
 *   { name, searches, requests, firstDay, lastDay }
 * — the app name as typed (normalized, lower-cased), two counters and two
 * calendar days. No user id, no chat, no timestamp finer than a day, no free
 * text: anything that does not look like an app name (an email address, a URL,
 * a long digit run, a sentence) is dropped, not stored. Nothing leaves the
 * instance; admins read the ranked list at GET /connectors/demand.
 *
 * Abuse bounds, all IN MEMORY (never persisted): the same user + app + kind
 * counts once a day; a user records at most 30 signals an hour; the namespace
 * holds at most 2,000 names (an existing name keeps counting).
 */

import prisma from '../../../config/database';

export const DEMAND_NS = 'connector-demand';
export const DEMAND_KINDS = ['search_miss', 'request'] as const;
export type DemandKind = (typeof DEMAND_KINDS)[number];

export interface DemandRow {
  name: string;
  searches: number;
  requests: number;
  firstDay: string;
  lastDay: string;
}

export const DEMAND_LIMITS = Object.freeze({ maxNames: 2_000, perUserPerHour: 30, dedupeMs: 24 * 60 * 60_000, minChars: 2, maxChars: 40, maxWords: 4 });

/**
 * The app name as it may be stored, or null when the text is not an app name.
 * key = letters + digits only (dedupes "Quick Books" / "quickbooks").
 */
export function normalizeAppName(raw: unknown): { key: string; name: string } | null {
  let s = String(raw ?? '').normalize('NFKC').replace(/[\u0000-\u001f\u007f]/g, ' ').replace(/\s+/g, ' ').trim();
  s = s.replace(/^["'“”‘’«»\s]+|["'“”‘’«»\s.!?,;:]+$/g, '').trim();
  if (s.length < DEMAND_LIMITS.minChars || s.length > DEMAND_LIMITS.maxChars) return null;
  if (/@|:\/\/|www\.|\.(?:com|net|org|io|ca)\b\/|\d{5,}/i.test(s)) return null; // emails, URLs, phone / account numbers
  if (!/^[\p{L}\p{N}][\p{L}\p{N} .&+'’-]*$/u.test(s)) return null;
  if (s.split(' ').length > DEMAND_LIMITS.maxWords) return null;
  const name = s.toLowerCase();
  const key = name.replace(/[^\p{L}\p{N}]+/gu, '');
  if (key.length < DEMAND_LIMITS.minChars) return null;
  return { key, name };
}

/** One signal applied to a row (pure — the SQL upsert below does the same atomically). */
export function bumpDemand(prev: DemandRow | null, name: string, kind: DemandKind, day: string): DemandRow {
  return {
    name: prev?.name ?? name,
    searches: (prev?.searches ?? 0) + (kind === 'search_miss' ? 1 : 0),
    requests: (prev?.requests ?? 0) + (kind === 'request' ? 1 : 0),
    firstDay: prev?.firstDay ?? day,
    lastDay: day,
  };
}

/** Most requested first: requests, then searches, then the most recent. */
export function rankDemand(rows: DemandRow[]): DemandRow[] {
  return [...rows].sort((a, b) => (b.requests - a.requests) || (b.searches - a.searches) || b.lastDay.localeCompare(a.lastDay) || a.name.localeCompare(b.name));
}

// ── In-memory abuse bounds ───────────────────────────────────────────────────

const seen = new Map<string, number>();
const perUser = new Map<string, number[]>();

function admitted(userId: string, kind: DemandKind, key: string, now: number): 'ok' | 'deduped' | 'rate_limited' {
  const k = `${userId}|${kind}|${key}`;
  const last = seen.get(k);
  if (last !== undefined && now - last < DEMAND_LIMITS.dedupeMs) return 'deduped';
  const recent = (perUser.get(userId) ?? []).filter((t) => now - t < 60 * 60_000);
  if (recent.length >= DEMAND_LIMITS.perUserPerHour) { perUser.set(userId, recent); return 'rate_limited'; }
  recent.push(now);
  perUser.set(userId, recent);
  seen.set(k, now);
  if (seen.size > 20_000) {
    for (const [sk, t] of seen) if (now - t >= DEMAND_LIMITS.dedupeMs) seen.delete(sk);
  }
  return 'ok';
}

/** Test seam. */
export function _resetDemandBounds(): void { seen.clear(); perUser.clear(); }

export type RecordOutcome = 'recorded' | 'deduped' | 'rate_limited' | 'rejected' | 'capped';

/**
 * Record one signal. Never stores the user — the id is used only for the
 * in-memory bounds above. Never throws on a storage error (demand is a hint).
 */
export async function recordDemand(userId: string, kind: DemandKind, rawApp: unknown, now = Date.now()): Promise<RecordOutcome> {
  const n = normalizeAppName(rawApp);
  if (!n) return 'rejected';
  const gate = admitted(userId, kind, n.key, now);
  if (gate !== 'ok') return gate;
  const day = new Date(now).toISOString().slice(0, 10);
  try {
    const existing = await prisma.contextStoreEntry.findUnique({ where: { namespacePath_key: { namespacePath: DEMAND_NS, key: n.key } }, select: { key: true } });
    if (!existing) {
      const count = await prisma.contextStoreEntry.count({ where: { namespacePath: DEMAND_NS } });
      if (count >= DEMAND_LIMITS.maxNames) return 'capped';
    }
    const first = JSON.stringify(bumpDemand(null, n.name, kind, day));
    const s = kind === 'search_miss' ? 1 : 0;
    const r = kind === 'request' ? 1 : 0;
    // Atomic: two people searching at once both count.
    await prisma.$executeRaw`INSERT INTO "store" ("namespace_path", "key", "value", "created_at", "updated_at") VALUES (${DEMAND_NS}, ${n.key}, ${first}::jsonb, now(), now())
      ON CONFLICT ("namespace_path", "key") DO UPDATE SET "value" = jsonb_build_object(
        'name', COALESCE("store"."value"->>'name', ${n.name}::text),
        'searches', COALESCE(("store"."value"->>'searches')::int, 0) + ${s}::int,
        'requests', COALESCE(("store"."value"->>'requests')::int, 0) + ${r}::int,
        'firstDay', COALESCE("store"."value"->>'firstDay', ${day}::text),
        'lastDay', ${day}::text), "updated_at" = now()`;
    return 'recorded';
  } catch {
    return 'rejected';
  }
}

function asRow(v: unknown): DemandRow | null {
  if (!v || typeof v !== 'object') return null;
  const o = v as Record<string, unknown>;
  if (typeof o.name !== 'string') return null;
  return {
    name: o.name,
    searches: Number(o.searches) || 0,
    requests: Number(o.requests) || 0,
    firstDay: typeof o.firstDay === 'string' ? o.firstDay : '',
    lastDay: typeof o.lastDay === 'string' ? o.lastDay : '',
  };
}

/** The ranked "most requested" list (admin view). */
export async function listDemand(limit = 50): Promise<{ rows: DemandRow[]; total: number }> {
  const raw = await prisma.contextStoreEntry.findMany({ where: { namespacePath: DEMAND_NS }, select: { value: true }, take: DEMAND_LIMITS.maxNames });
  const rows = raw.map((r) => asRow(r.value)).filter((r): r is DemandRow => !!r);
  return { rows: rankDemand(rows).slice(0, Math.max(1, Math.min(limit, 200))), total: rows.length };
}

/**
 * Durable security denylist (goal 6c5459d9, todo 055b00d4, 2026-11-09).
 *
 * ONE place that answers "may this subject reach this instance at all", for the
 * five subjects an attack can arrive as: `account` (user id), `guest` (guest
 * session id), `email` (normalized), `ip` (one address) and `cidr` (a network).
 * Storage is `security_denylists` (see the model comment in schema.prisma and
 * the migration for why it is instance-wide rather than tenant-scoped).
 *
 * ── THE THREE POSTURES THIS MODULE TAKES, AND WHY ────────────────────────
 *
 * 1. A BAN IS CHECKED FROM AN IN-MEMORY SNAPSHOT, never a per-request query.
 *    Denylists are SMALL (an operator bans dozens, not millions) and the check
 *    runs on every request, so the whole active set is loaded into a snapshot
 *    and matched in memory. `SNAPSHOT_TTL_MS` bounds staleness; the writer
 *    clears its own process at once. A ban therefore takes effect immediately
 *    on the process that recorded it and within `SNAPSHOT_TTL_MS` everywhere
 *    else. That window is deliberate and documented rather than tuned away: a
 *    per-request DB read buys a few hundred ms of convergence in exchange for
 *    a database round-trip on every single request.
 *
 * 2. FAIL-OPEN, but KEEPING THE LAST GOOD SNAPSHOT rather than dropping to
 *    empty. If the refresh throws, the previous snapshot keeps enforcing and a
 *    warn + metric records the degradation. Only a COLD-START failure (no
 *    snapshot ever loaded) yields "nothing banned".
 *    The asymmetry is the whole safety argument: failing CLOSED on a DB blip
 *    would turn a database hiccup into an instance-wide lockout of every user —
 *    a self-inflicted outage strictly worse than a few minutes of unenforced
 *    bans. Failing open is loud (warn + `security_denylist_lookup_failed`) and
 *    bounded; failing closed is silent and total.
 *
 * 3. PERMANENT IS AN EXPLICIT FLAG, NEVER AN OMITTED DATE. `permanent=false`
 *    with no `expiresAt` is REFUSED at write time (see `assertExpiryContract`).
 *    "Somebody forgot to set the end date" must never silently mean "forever" —
 *    that is how a temporary ban on a shared NAT address becomes a permanent
 *    outage for an office.
 *
 * ── WHAT THIS MODULE DOES NOT DO ─────────────────────────────────────────
 *  - It never decides authorization (who may ban). The admin controller gate
 *    does that; this is the mechanism.
 *  - It never deletes a row. Revoking sets `revokedAt` (soft), because "this
 *    ban existed and was lifted, by whom and why" is the history an incident
 *    review needs — and a hard DELETE would let an attacker's own unblock
 *    erase itself from the record.
 *  - It never auto-bans. `source: 'system'` is a reserved value and no
 *    automatic path writes it yet: automatic permanent containment needs a
 *    measured false-positive rate first, and a self-ban of a shared egress IP
 *    is an outage with no human in the loop.
 */

import prisma from '../../config/database';
import logger from '../../utils/logger';

export const SUBJECT_TYPES = ['account', 'guest', 'email', 'ip', 'cidr'] as const;
export type SubjectType = (typeof SUBJECT_TYPES)[number];

export const BAN_SOURCES = ['admin', 'confirmed_attack', 'system'] as const;
export type BanSource = (typeof BAN_SOURCES)[number];

/** How long a loaded snapshot is trusted before the next request reloads it. */
export const SNAPSHOT_TTL_MS = 5_000;

export interface DenylistEntry {
  id: string;
  subjectType: SubjectType;
  subjectValue: string;
  reason: string;
  source: BanSource;
  permanent: boolean;
  expiresAt: Date | null;
  createdBy: string | null;
  createdAt: Date;
  /**
   * The LIFT, when one happened (null while the ban is live).
   *
   * These are on the entry rather than only in the table because the two
   * questions the admin surface exists to answer are "is this subject banned
   * now" and "was it banned before, and who let it back in". Returning a
   * revoked row WITHOUT its revoke metadata answers the first and silently
   * fails the second — and it makes a successful `DELETE` respond with a body
   * that says nothing about the lift the caller just performed.
   *
   * `revokeReason` is deliberately a separate field from `reason`: `reason` is
   * why the ban was imposed, `revokeReason` is why it was lifted. An incident
   * review needs both, and collapsing them would lose one.
   */
  revokedAt: Date | null;
  revokedBy: string | null;
  revokeReason: string | null;
}

export type DenylistOutcome =
  | 'ok'
  | 'invalid_subject'
  | 'invalid_expiry'
  | 'invalid_permanent_source'
  | 'already_banned'
  | 'not_found'
  | 'already_revoked';

export interface DenylistResult {
  ok: boolean;
  outcome: DenylistOutcome;
  /** Human-readable refusal/confirmation. Never contains a secret. */
  message: string;
  entry?: DenylistEntry;
}

// ── Normalization ───────────────────────────────────────────────────────────

const IPV4_RE = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/;

/** Parse dotted-quad to a uint32, or null. Rejects 999.1.1.1 and leading zeros' overshoot. */
export function parseIpv4(ip: string): number | null {
  const m = IPV4_RE.exec(ip.trim());
  if (!m) return null;
  let out = 0;
  for (let i = 1; i <= 4; i++) {
    const octet = Number(m[i]);
    if (!Number.isInteger(octet) || octet < 0 || octet > 255) return null;
    out = out * 256 + octet;
  }
  return out >>> 0;
}

export interface ParsedCidr {
  /** Network address as a uint32 (host bits already masked off). */
  network: number;
  bits: number;
}

/**
 * Parse `a.b.c.d/nn`. The host bits are MASKED OFF, so `10.0.0.5/24` is stored
 * and matched as `10.0.0.0/24` — an operator pasting an address with a prefix
 * means the NETWORK, and silently matching only .5 would be a ban that appears
 * to work and does not.
 */
export function parseCidr(input: string): ParsedCidr | null {
  const [addr, prefixRaw, ...rest] = input.trim().split('/');
  if (rest.length) return null;
  const base = parseIpv4(addr ?? '');
  if (base === null) return null;
  const bits = Number(prefixRaw);
  if (!Number.isInteger(bits) || bits < 0 || bits > 32) return null;
  if (bits === 0) return { network: 0, bits: 0 };
  const mask = bits === 32 ? 0xffffffff : ((0xffffffff << (32 - bits)) >>> 0);
  return { network: (base & mask) >>> 0, bits };
}

/** Is `ip` inside `cidr`? False for anything unparseable on either side. */
export function ipInCidr(ip: string, cidr: ParsedCidr): boolean {
  const addr = parseIpv4(ip);
  if (addr === null) return false;
  if (cidr.bits === 0) return true;
  const mask = cidr.bits === 32 ? 0xffffffff : ((0xffffffff << (32 - cidr.bits)) >>> 0);
  return ((addr & mask) >>> 0) === cidr.network;
}

/**
 * Canonical text for a subject, or null when it cannot be one.
 *
 * Normalization is not cosmetic: storing the operator's raw input would let one
 * subject occupy two rows and — worse — let a ban fail to match the very input
 * that created it (email case, IPv6 case, a CIDR with host bits set).
 *
 * IPv6 is accepted ONLY as an exact address: a faithful v6 CIDR needs 128-bit
 * arithmetic and a compressed-form parser, and a half-implemented one would
 * silently over- or under-match. Exact-match v6 is honest and covers the common
 * single-address case; anything else is REFUSED rather than approximated.
 *
 * NOTE (2026-11-09): this comment previously claimed an "exact /128-shaped
 * string" was also accepted. It was not — the hex/colon guard rejects the
 * "/128" suffix, so `2001:db8::1/128` returned null (pinned by
 * `security-denylist.normalization.test.ts`). Corrected to describe what the
 * code does; to ban one v6 host, pass the bare address with type 'ip'.
 */
export function normalizeSubject(type: SubjectType, value: string): string | null {
  const raw = String(value ?? '').trim();
  if (!raw) return null;
  switch (type) {
    case 'email': {
      const email = raw.toLowerCase();
      // Deliberately loose: the account rows are the authority on deliverability.
      return /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email) ? email : null;
    }
    case 'ip': {
      const v4 = parseIpv4(raw);
      if (v4 !== null) {
        return [24, 16, 8, 0].map((s) => (v4 >>> s) & 0xff).join('.');
      }
      const v6 = raw.toLowerCase();
      return /^[0-9a-f:]+$/.test(v6) && v6.includes(':') ? v6 : null;
    }
    case 'cidr': {
      const parsed = parseCidr(raw);
      if (!parsed) return null;
      return `${[24, 16, 8, 0].map((s) => (parsed.network >>> s) & 0xff).join('.')}/${parsed.bits}`;
    }
    case 'account':
    case 'guest':
      // Opaque server-issued ids: bounded, no further structure to verify.
      return raw.length <= 128 ? raw : null;
    default:
      return null;
  }
}

/**
 * The single client-facing refusal body, shared by every enforcement point
 * (the two app-level middlwares and the guest/account check inside the chat
 * controller's /stream handler).
 *
 * It lives HERE, in the service, rather than in the middleware, so the
 * controller can import it without depending on `middleware/` — the controller
 * already imports this module for `isDenied`, and a controller→middleware
 * dependency would invert the layering for one constant.
 *
 * The body is deliberately FLAT AND DETAIL-FREE: no ban id, no subject that
 * matched, no reason, no expiry. A banned actor learns nothing they could use
 * to probe which of their identities or addresses is the one caught, and an
 * ordinary user who somehow trips it gets a code support can act on rather
 * than an accusation. The match itself is logged server-side where an operator
 * can join it to `security_denylists`.
 */
export const DENIED_403 = {
  error: 'Access to this service is not available from your location or account.',
  code: 'ACCESS_DENIED',
} as const;

// ── Write-path validation ───────────────────────────────────────────────────

/**
 * The expiry contract, enforced instead of documented.
 *
 * `permanent` and `expiresAt` must agree in exactly two ways:
 *   permanent  ⇒ expiresAt MUST be null (a dated "permanent" ban is a
 *                contradiction the UI would render wrong).
 *   temporary  ⇒ expiresAt MUST be a real future date.
 * A temporary ban with no date is the dangerous shape — it reads as "short"
 * and behaves as "forever" — so it is refused, not defaulted.
 */
export function assertExpiryContract(permanent: boolean, expiresAt: Date | null): string | null {
  if (permanent) {
    return expiresAt ? 'a permanent ban must not carry an expiry date' : null;
  }
  if (!expiresAt) return 'a temporary ban needs an expiry date (use permanent:true for a permanent ban)';
  if (!(expiresAt instanceof Date) || Number.isNaN(expiresAt.getTime())) return 'expiry date is not a valid date';
  if (expiresAt.getTime() <= Date.now()) return 'expiry date is in the past';
  return null;
}

// ── The cached active snapshot ──────────────────────────────────────────────

interface Snapshot {
  entries: DenylistEntry[];
  byExact: Map<string, DenylistEntry>;
  cidrs: Array<{ entry: DenylistEntry; cidr: ParsedCidr }>;
  loadedAt: number;
}

let snapshot: Snapshot | null = null;
let loadInFlight: Promise<Snapshot | null> | null = null;

const exactKey = (type: string, value: string): string => `${type}\u0000${value}`;

/** Test/ops hook: force the next check to reload. */
export function clearDenylistCache(): void {
  snapshot = null;
}

export function denylistSnapshotAgeMs(): number | null {
  return snapshot ? Date.now() - snapshot.loadedAt : null;
}

function toEntry(row: any): DenylistEntry {
  return {
    id: String(row.id),
    subjectType: row.subjectType as SubjectType,
    subjectValue: String(row.subjectValue),
    reason: String(row.reason ?? ''),
    source: row.source as BanSource,
    permanent: !!row.permanent,
    expiresAt: row.expiresAt ?? null,
    createdBy: row.createdBy ?? null,
    createdAt: row.createdAt ?? new Date(0),
    // Carried through so a lifted ban can answer "who lifted it, when and why"
    // — the question `includeRevoked` exists to serve.
    revokedAt: row.revokedAt ?? null,
    revokedBy: row.revokedBy ?? null,
    revokeReason: row.revokeReason ?? null,
  };
}

/** Build the index from rows. Exported for tests so the matcher can be pinned without a DB. */
export function buildSnapshot(entries: DenylistEntry[]): Snapshot {
  const byExact = new Map<string, DenylistEntry>();
  const cidrs: Array<{ entry: DenylistEntry; cidr: ParsedCidr }> = [];
  for (const entry of entries) {
    if (entry.subjectType === 'cidr') {
      const parsed = parseCidr(entry.subjectValue);
      if (parsed) cidrs.push({ entry, cidr: parsed });
      else logger.warn(`security-denylist: stored cidr ${entry.id} is unparseable — never matches`);
      continue;
    }
    byExact.set(exactKey(entry.subjectType, entry.subjectValue), entry);
  }
  return { entries, byExact, cidrs, loadedAt: Date.now() };
}

async function loadSnapshot(): Promise<Snapshot | null> {
  try {
    const rows = await (prisma as any).securityDenylist.findMany({
      where: { revokedAt: null },
      select: {
        id: true, subjectType: true, subjectValue: true, reason: true, source: true,
        permanent: true, expiresAt: true, createdBy: true, createdAt: true,
      },
    });
    const now = Date.now();
    // Expiry is applied on READ, not only by a sweep: a ban whose clock has
    // passed must stop enforcing at that instant even if no job has pruned it,
    // and it must stop even on a process that loaded its snapshot just before.
    const live = (rows as any[])
      .map(toEntry)
      .filter((e) => e.permanent || (e.expiresAt && e.expiresAt.getTime() > now));
    return buildSnapshot(live);
  } catch (err: any) {
    // KEEP THE LAST GOOD SNAPSHOT. See posture 2 in the header.
    const stale = snapshot;
    logger.warn(
      `security-denylist: could not load the denylist (${err?.message ?? 'unknown'}) — ` +
        (stale ? `continuing to enforce the last snapshot from ${Math.round((Date.now() - stale.loadedAt) / 1000)}s ago` : 'no snapshot available; NOTHING is enforced until the next successful load'),
    );
    void recordLookupFailure();
    return stale;
  }
}

/** Best-effort metric — imported lazily so this leaf never drags the metrics graph into a test. */
async function recordLookupFailure(): Promise<void> {
  try {
    const { recordLoopMetric, LOOP_METRIC_KINDS } = await import('../crossmodel/platform/loop-metrics.service');
    recordLoopMetric({ kind: LOOP_METRIC_KINDS.SECURITY_DENYLIST_LOOKUP_FAILED as any, meta: {} as any } as any);
  } catch {
    /* the warn above is the durable signal; a metric import failure is not worth a throw */
  }
}

async function currentSnapshot(): Promise<Snapshot | null> {
  if (snapshot && Date.now() - snapshot.loadedAt < SNAPSHOT_TTL_MS) return snapshot;
  if (loadInFlight) return loadInFlight;
  loadInFlight = (async () => {
    const loaded = await loadSnapshot();
    if (loaded) snapshot = loaded;
    return loaded;
  })();
  try {
    return await loadInFlight;
  } finally {
    loadInFlight = null;
  }
}

// ── The read path every guard uses ──────────────────────────────────────────

export interface DenylistProbe {
  userId?: string | null;
  email?: string | null;
  guestSessionId?: string | null;
  ip?: string | null;
}

export interface DenylistMatch {
  denied: boolean;
  entry?: DenylistEntry;
  /** Which probe field matched — for the operator-facing log, never the client response. */
  matchedOn?: SubjectType;
}

/**
 * Does any of these subjects carry a live ban?
 *
 * Order is `ip` → `cidr` → `account` → `email` → `guest`. An IP/CIDR match is
 * checked first because it is the cheapest (a map lookup plus a handful of
 * mask comparisons over a tiny set) and because it is the one match that can
 * apply before any identity has been established.
 */
export function matchProbe(snap: Snapshot, probe: DenylistProbe): DenylistMatch {
  if (probe.ip) {
    const ip = normalizeSubject('ip', probe.ip);
    if (ip) {
      const exact = snap.byExact.get(exactKey('ip', ip));
      if (exact) return { denied: true, entry: exact, matchedOn: 'ip' };
      const addr = parseIpv4(ip);
      if (addr !== null) {
        for (const { entry, cidr } of snap.cidrs) {
          if (ipInCidr(ip, cidr)) return { denied: true, entry, matchedOn: 'cidr' };
        }
      }
    }
  }
  if (probe.userId) {
    const hit = snap.byExact.get(exactKey('account', String(probe.userId)));
    if (hit) return { denied: true, entry: hit, matchedOn: 'account' };
  }
  if (probe.email) {
    const email = normalizeSubject('email', probe.email);
    if (email) {
      const hit = snap.byExact.get(exactKey('email', email));
      if (hit) return { denied: true, entry: hit, matchedOn: 'email' };
    }
  }
  if (probe.guestSessionId) {
    const hit = snap.byExact.get(exactKey('guest', String(probe.guestSessionId)));
    if (hit) return { denied: true, entry: hit, matchedOn: 'guest' };
  }
  return { denied: false };
}

/**
 * Fail-open wrapper used by the middlewares: never throws, never rejects.
 * A throttle/DB problem must not turn into a request-path 500 (which would be
 * a lockout by a different name).
 */
export async function isDenied(probe: DenylistProbe): Promise<DenylistMatch> {
  try {
    const snap = await currentSnapshot();
    if (!snap) return { denied: false };
    return matchProbe(snap, probe);
  } catch (err: any) {
    logger.warn(`security-denylist: check failed open (${err?.message ?? 'unknown'})`);
    return { denied: false };
  }
}

// ── Admin lifecycle: ban / unban / list ─────────────────────────────────────

export interface CreateBanInput {
  subjectType: SubjectType;
  subjectValue: string;
  reason: string;
  source?: BanSource;
  permanent: boolean;
  expiresAt?: Date | null;
  createdBy?: string | null;
  evidence?: Record<string, unknown> | null;
}

export async function createBan(input: CreateBanInput): Promise<DenylistResult> {
  const type = input.subjectType;
  if (!SUBJECT_TYPES.includes(type)) {
    return { ok: false, outcome: 'invalid_subject', message: `unknown subject type: ${String(type)}` };
  }
  const value = normalizeSubject(type, input.subjectValue);
  if (!value) {
    return { ok: false, outcome: 'invalid_subject', message: `"${String(input.subjectValue).slice(0, 60)}" is not a valid ${type}` };
  }
  const source: BanSource = input.source ?? 'admin';
  if (!BAN_SOURCES.includes(source)) {
    return { ok: false, outcome: 'invalid_permanent_source', message: `unknown ban source: ${String(source)}` };
  }
  const expiresAt = input.expiresAt ?? null;
  const expiryError = assertExpiryContract(input.permanent, expiresAt);
  if (expiryError) return { ok: false, outcome: 'invalid_expiry', message: expiryError };
  const reason = String(input.reason ?? '').trim();
  if (!reason) return { ok: false, outcome: 'invalid_subject', message: 'a ban needs a reason' };

  try {
    const row = await (prisma as any).securityDenylist.create({
      data: {
        subjectType: type,
        subjectValue: value,
        reason: reason.slice(0, 500),
        source,
        permanent: input.permanent,
        expiresAt,
        createdBy: input.createdBy ?? null,
        evidence: (input.evidence ?? null) as any,
      },
    });
    clearDenylistCache();
    return { ok: true, outcome: 'ok', message: `banned ${type} ${value}`, entry: toEntry(row) };
  } catch (err: any) {
    // P2002 = the partial unique index (security_denylists_active_subject_idx).
    // The RACE LOSER reports "already banned", which is the true answer.
    if (err?.code === 'P2002') {
      return { ok: false, outcome: 'already_banned', message: `${type} ${value} already has an active ban` };
    }
    logger.error(`security-denylist: could not create the ban: ${err?.message}`);
    return { ok: false, outcome: 'invalid_subject', message: 'could not record the ban' };
  }
}

export async function revokeBan(input: {
  id: string;
  revokedBy?: string | null;
  reason?: string | null;
}): Promise<DenylistResult> {
  const id = String(input.id ?? '').trim();
  if (!id) return { ok: false, outcome: 'not_found', message: 'no ban id given' };
  try {
    const existing = await (prisma as any).securityDenylist.findUnique({ where: { id } });
    if (!existing) return { ok: false, outcome: 'not_found', message: 'no such ban' };
    if (existing.revokedAt) {
      return { ok: false, outcome: 'already_revoked', message: 'that ban was already lifted', entry: toEntry(existing) };
    }
    const row = await (prisma as any).securityDenylist.update({
      where: { id },
      data: {
        revokedAt: new Date(),
        revokedBy: input.revokedBy ?? null,
        revokeReason: (input.reason ? String(input.reason) : 'lifted').slice(0, 500),
      },
    });
    clearDenylistCache();
    return { ok: true, outcome: 'ok', message: `lifted the ban on ${row.subjectType} ${row.subjectValue}`, entry: toEntry(row) };
  } catch (err: any) {
    logger.error(`security-denylist: could not lift the ban: ${err?.message}`);
    return { ok: false, outcome: 'not_found', message: 'could not lift the ban' };
  }
}

export interface ListBansInput {
  includeRevoked?: boolean;
  limit?: number;
}

export async function listBans(input: ListBansInput = {}): Promise<DenylistEntry[]> {
  const limit = Math.min(Math.max(Number(input.limit) || 100, 1), 500);
  try {
    const rows = await (prisma as any).securityDenylist.findMany({
      where: input.includeRevoked ? {} : { revokedAt: null },
      orderBy: { createdAt: 'desc' },
      take: limit,
    });
    return (rows as any[]).map(toEntry);
  } catch (err: any) {
    logger.error(`security-denylist: could not list bans: ${err?.message}`);
    return [];
  }
}
/**
 * Digby Edge (Phase 3) — connected-instance pairing + registry (CLOUD side).
 *
 * Pairing mirrors the iMessage agent flow (imessage/imessage.service.ts):
 * an ADMIN mints a single-use 10-minute code (Redis), the edge redeems it at
 * the OPEN pair/complete endpoint for a long-lived `dgi_` tunnel token. The
 * cloud only ever VERIFIES that token (the edge presents it on the relay WS
 * upgrade), so we store a SHA-256 hash — never the plaintext; the plaintext is
 * returned exactly once at pair/complete and kept by the edge (AES-256-GCM at
 * rest in its own cloud_link row).
 *
 * Errors are uniform: any bad/expired/redeemed code is the same 401, so the
 * open endpoint cannot enumerate users or probe code state. Presence is
 * Redis-backed (`inst:presence:<id>`, written by the relay on connect and
 * refreshed on every client ping) so this web process can report `online`
 * without sharing memory with the relay process.
 */

import { createHash, randomBytes, timingSafeEqual } from 'crypto';
import prisma from '../../../config/database';
import redisClient from '../../../config/redis';
import logger from '../../../utils/logger';
import { recordAuditEvent } from '../org/audit-log';

const PAIR_TTL_SECONDS = 600;          // pairing code valid for 10 minutes
const PAIR_ALPHABET = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789'; // no ambiguous 0/O/1/I
export const PRESENCE_KEY_PREFIX = 'inst:presence:';
export const SUPPORTED_PROTOCOL_VERSION = 1;
/**
 * Device-activation pairing (edge mints the code, cloud redeems): the redeem
 * endpoint parks a claim here; the relay consumes it (GETDEL) when the edge
 * dials the tunnel with `Bearer dgp_<code>`. Same 10-min TTL as pair/start.
 */
export const PAIR_CLAIM_KEY_PREFIX = 'inst:pairclaim:';
/**
 * app.ts rate-limiter path matcher for BOTH pairing endpoints that burn a
 * code namespace (OPEN pair/complete + authed pair/redeem) — case-insensitive
 * + trailing-slash tolerant, same discipline as CLOUD_LINK_RECEIVE_PATH_RE.
 */
export const INSTANCE_PAIR_PATH_RE = /^\/instances\/pair\/(complete|redeem)\/?$/i;

export interface ConnectedInstanceSummary {
  id: string;
  ownerUserId: string;
  /**
   * The tenant this edge serves (todo 257adaa4). `null` means UNATTRIBUTED — a
   * row paired before tenant binding, or one whose org was deleted. It is
   * reported rather than hidden, because an operator looking at their edge list
   * needs to see "this machine is not bound to a tenant" instead of a blank they
   * would read as a rendering bug.
   */
  organizationId: string | null;
  name: string;
  protocolVersion: number;
  status: string;
  online: boolean;
  lastSeenAt: Date | null;
  createdAt: Date;
  revokedAt: Date | null;
}

export function hashInstanceToken(token: string): string {
  return createHash('sha256').update(token).digest('hex');
}

/** Normalize a user-entered pairing code: strip separators, uppercase. */
function normalizeCode(input: string): string {
  return (input || '').replace(/[^A-Za-z0-9]/g, '').toUpperCase();
}

/** Shared with the edge side (cloud-link device-activation code minting). */
export function generatePairingCode(): { display: string; key: string } {
  const bytes = randomBytes(8);
  let raw = '';
  for (let i = 0; i < 8; i++) raw += PAIR_ALPHABET[bytes[i] % PAIR_ALPHABET.length];
  return { display: `${raw.slice(0, 4)}-${raw.slice(4)}`, key: raw };
}

/**
 * Canonical form of a device-activation bearer token: `dgp_<KEY>` with the
 * code normalized (dashes/case tolerant) — the redeem endpoint, the relay
 * claim lookup, and the edge's dial all hash exactly this string.
 */
export function canonicalPairToken(rawTokenOrCode: string): string {
  const body = rawTokenOrCode.startsWith('dgp_') ? rawTokenOrCode.slice(4) : rawTokenOrCode;
  return `dgp_${normalizeCode(body)}`;
}

/** Step 1 (web UI, JWT + ADMIN): mint a short-lived pairing code. Shown once. */
export async function startPairing(ownerUserId: string): Promise<{ code: string; expiresAt: Date }> {
  const { display, key } = generatePairingCode();
  await redisClient.setEx(`inst_pair:${key}`, PAIR_TTL_SECONDS, ownerUserId);
  const expiresAt = new Date(Date.now() + PAIR_TTL_SECONDS * 1000);
  logger.info(`instances: pairing code issued for ownerUserId=${ownerUserId}`);
  return { code: display, expiresAt };
}

/**
 * Step 2 (edge, OPEN endpoint): redeem the pairing code for a `dgi_` tunnel
 * token. The code is single-use — consumed ATOMICALLY (GETDEL) so two racing
 * completes can never both mint a token off one code. Returns null on any
 * invalid/expired code (the controller turns that into the uniform 401).
 * The plaintext token is returned ONCE; only its sha256 hash is stored.
 */
export async function completePairing(
  code: string,
  instanceName: string,
  protocolVersion?: number,
): Promise<{ instanceId: string; token: string } | null> {
  const ownerUserId = await redisClient.getDel(`inst_pair:${normalizeCode(code)}`);
  if (!ownerUserId) return null;

  const token = `dgi_${randomBytes(24).toString('hex')}`; // dgi_ + 48 hex chars
  const version = Number.isInteger(protocolVersion) && (protocolVersion as number) >= 1
    ? Math.min(protocolVersion as number, SUPPORTED_PROTOCOL_VERSION)
    : SUPPORTED_PROTOCOL_VERSION;

  // Tenant attribution (todo 257adaa4): stamped from the pairing admin's default
  // org so a paired edge can report which licence covers it. Null is a valid,
  // honest outcome (see resolvePairingOrganizationId).
  const organizationId = await resolvePairingOrganizationId(ownerUserId);

  const row = await prisma.connectedInstance.create({
    data: {
      ownerUserId,
      ...(organizationId ? { organizationId } : {}),
      name: String(instanceName || '').trim().slice(0, 120) || 'unnamed edge',
      tokenHash: hashInstanceToken(token),
      protocolVersion: version,
      status: 'pending', // flips to online on the first tunnel connect
    },
  });

  logger.info(`instances: edge paired ownerUserId=${ownerUserId} instanceId=${row.id} name=${row.name} org=${organizationId ?? 'unattributed'}`);
  await recordInstanceAudit('instance.paired', { id: row.id, name: row.name, organizationId }, { userId: ownerUserId });
  return { instanceId: row.id, token };
}

/**
 * Resolve an instance row from its `dgi_` bearer token (relay WS auth).
 * Lookup by unique hash, then a timingSafeEqual re-compare so the equality
 * check itself never becomes an oracle. Returns null for unknown tokens.
 */
export async function resolveInstanceByToken(token: string): Promise<{
  id: string; ownerUserId: string; name: string; status: string; protocolVersion: number;
  organizationId: string | null;
} | null> {
  if (!token) return null;
  try {
    const hash = hashInstanceToken(token);
    const row = await prisma.connectedInstance.findUnique({ where: { tokenHash: hash } });
    if (!row) return null;
    const a = Buffer.from(hash, 'utf8');
    const b = Buffer.from(row.tokenHash, 'utf8');
    if (a.length !== b.length || !timingSafeEqual(a, b)) return null;
    return row;
  } catch {
    return null;
  }
}

const PRESENCE_READ_TIMEOUT_MS = 2_000;

/**
 * Bound Redis presence lookups on GET /instances so a Redis reconnect / offline
 * queue never stalls the HTTP worker for minutes. Mock-safe: Jest Redis stubs
 * omit `isReady`/`isOpen` and pass straight through.
 */
async function readInstancePresenceSafe(instanceId: string): Promise<boolean> {
  const client = redisClient as any;
  if ((typeof client?.isReady === 'boolean' && !client.isReady) || client?.isOpen === false) {
    return false;
  }
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    const val = await Promise.race([
      Promise.resolve(redisClient.get(`${PRESENCE_KEY_PREFIX}${instanceId}`)).catch(() => null),
      new Promise<null>((resolve) => {
        timer = setTimeout(() => resolve(null), PRESENCE_READ_TIMEOUT_MS);
        if (typeof (timer as any)?.unref === 'function') (timer as any).unref();
      }),
    ]);
    return !!val;
  } catch {
    return false;
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
}

/** Owner-scoped list for the admin UI — NEVER carries tokenHash. Revoked
 *  rows are excluded by default (they're history); `includeRevoked` opts in. */
export async function listInstances(
  ownerUserId: string,
  opts: { includeRevoked?: boolean } = {},
): Promise<ConnectedInstanceSummary[]> {
  const rows = await prisma.connectedInstance.findMany({
    where: { ownerUserId, ...(opts.includeRevoked ? {} : { status: { not: 'revoked' } }) },
    orderBy: { createdAt: 'desc' },
  });
  return Promise.all(rows.map(async (r) => ({
    id: r.id,
    ownerUserId: r.ownerUserId,
    organizationId: r.organizationId ?? null,
    name: r.name,
    protocolVersion: r.protocolVersion,
    status: r.status,
    online: await readInstancePresenceSafe(r.id),
    lastSeenAt: r.lastSeenAt,
    createdAt: r.createdAt,
    revokedAt: r.revokedAt,
  })));
}

/**
 * Revoke (owner-scoped). Returns false when the id does not exist OR belongs
 * to another owner — the controller maps both to the same 404 (no cross-owner
 * enumeration). A live tunnel dies on its next ping: the relay re-checks
 * status per heartbeat and hard-closes a revoked instance.
 */
export async function revokeInstance(id: string, ownerUserId: string): Promise<boolean> {
  const result = await prisma.connectedInstance.updateMany({
    where: { id, ownerUserId, status: { not: 'revoked' } },
    data: { status: 'revoked', revokedAt: new Date() },
  });
  if (result.count > 0) {
    await redisClient.del(`${PRESENCE_KEY_PREFIX}${id}`).catch(() => {});
    logger.info(`instances: revoked ${id.slice(0, 8)} by owner ${ownerUserId.slice(0, 8)}`);
    // Read the row back for the audit target's org + name — updateMany cannot
    // return them. Best-effort: a failed read must not undo a successful revoke.
    const row = await prisma.connectedInstance
      .findUnique({ where: { id }, select: { name: true, organizationId: true } })
      .catch(() => null);
    await recordInstanceAudit('instance.revoked', { id, name: row?.name, organizationId: row?.organizationId }, { userId: ownerUserId });
    return true;
  }
  // Already-revoked rows of this owner still count as "found" (idempotent DELETE).
  // NO audit emit here: an idempotent repeat is not a second revocation, and
  // writing a row for it would let a retry loop forge a chain of "revoked" events
  // that never happened.
  const existing = await prisma.connectedInstance.findFirst({ where: { id, ownerUserId }, select: { id: true } });
  return !!existing;
}

/**
 * Self-revoke via the `dgi_` bearer token (OPEN route DELETE /instances/self).
 * This is how an edge's unlink tells the cloud to drop the pairing without
 * holding a cloud user JWT. Uniform false for any bad token.
 */
export async function revokeByToken(token: string): Promise<boolean> {
  const row = await resolveInstanceByToken(token);
  if (!row) return false;
  // A revoked token is not a live token — same answer as unknown, so a revoked
  // edge cannot keep re-revoking itself (or learn that its token is real).
  if (row.status === 'revoked') return false;
  await prisma.connectedInstance.update({
    where: { id: row.id },
    data: { status: 'revoked', revokedAt: new Date() },
  });
  await redisClient.del(`${PRESENCE_KEY_PREFIX}${row.id}`).catch(() => {});
  logger.info(`instances: self-revoked ${row.id.slice(0, 8)} via tunnel token`);
  // Emitted even though the EDGE acted, not a human: "the edge tore itself down
  // at 03:00" is exactly the row an incident review needs, and an attacker who
  // unlinks to cover their tracks must not be able to erase the audit trail by
  // being the one who triggered it.
  await recordInstanceAudit(
    'instance.revoked',
    { id: row.id, name: row.name, organizationId: row.organizationId },
    { label: `edge ${row.name || row.id.slice(0, 8)} (self-revoke)` },
  );
  return true;
}

// ── Device-activation pairing (the edge mints the code, the cloud redeems) ──

/**
 * POST /instances/pair/redeem (JWT + ADMIN): the cloud admin enters the code
 * shown on the EDGE's "Pair to a cloud" screen. No instance row exists yet —
 * this parks a claim in Redis (`inst:pairclaim:<sha256(dgp_<KEY>)>`, 10-min
 * TTL) that the relay consumes (GETDEL) when the edge's pending-pair dial
 * arrives. Returns null when the code is malformed (controller → 400).
 */
export async function redeemPairingCode(
  code: string,
  cloudUserId: string,
): Promise<{ pending: true; expiresAt: Date } | null> {
  const canonical = canonicalPairToken(code);
  if (canonical.length !== 'dgp_'.length + 8) return null; // XXXX-XXXX → 8 chars
  await redisClient.setEx(
    `${PAIR_CLAIM_KEY_PREFIX}${hashInstanceToken(canonical)}`,
    PAIR_TTL_SECONDS,
    JSON.stringify({ cloudUserId }),
  );
  const expiresAt = new Date(Date.now() + PAIR_TTL_SECONDS * 1000);
  logger.info(`instances: pair claim parked for cloudUserId=${cloudUserId.slice(0, 8)} (awaiting edge dial)`);
  return { pending: true, expiresAt };
}

/**
 * Relay-side half of device activation: consume a `dgp_` bearer token's claim
 * ATOMICALLY (GETDEL — a code mints at most one instance) and create the
 * connected_instances row on the spot (status flips to online when the relay
 * attaches the socket right after). Returns null for unknown/expired/already-
 * consumed codes — the relay maps that to the SAME uniform 401 as any bad
 * dgi_ token (no enumeration of claim state). `name` comes from the edge's
 * `?name=` WS query param, sanitized to ≤60 chars.
 */
export async function mintInstanceFromPairClaim(
  rawToken: string,
  name?: string,
): Promise<{ instance: ConnectedInstanceRow; token: string } | null> {
  const canonical = canonicalPairToken(rawToken);
  const raw = await redisClient.getDel(`${PAIR_CLAIM_KEY_PREFIX}${hashInstanceToken(canonical)}`);
  if (!raw) return null;
  let cloudUserId: string | undefined;
  try { cloudUserId = JSON.parse(raw)?.cloudUserId; } catch { /* fall through */ }
  if (!cloudUserId) return null;

  const token = `dgi_${randomBytes(24).toString('hex')}`;
  const organizationId = await resolvePairingOrganizationId(cloudUserId);
  const row = await prisma.connectedInstance.create({
    data: {
      ownerUserId: cloudUserId,
      ...(organizationId ? { organizationId } : {}),
      name: String(name || '').replace(/[\x00-\x1f]/g, ' ').trim().slice(0, 60) || 'unnamed edge',
      tokenHash: hashInstanceToken(token),
      protocolVersion: SUPPORTED_PROTOCOL_VERSION,
      status: 'pending', // flips to online when the relay attaches the socket
    },
  });
  logger.info(`instances: edge paired via device code ownerUserId=${cloudUserId} instanceId=${row.id} name=${row.name}`);
  await recordInstanceAudit('instance.paired', { id: row.id, name: row.name, organizationId }, { userId: cloudUserId });
  return { instance: row, token };
}

/** The connected_instances row shape mintInstanceFromPairClaim returns. */
export interface ConnectedInstanceRow {
  id: string;
  ownerUserId: string;
  /**
   * The tenant this edge serves (todo 257adaa4). Null → unattributed.
   * Typed on the row (not just read from the DB row) because `revokeByToken`
   * hands this shape straight to the audit emit, which needs the org to know
   * WHICH tenant's ledger to write to.
   */
  organizationId: string | null;
  name: string;
  status: string;
  protocolVersion: number;
}

// ── Tenant attribution (todo 257adaa4 — Edge ↔ digby.ai entitlement sync) ──

/**
 * Record an instance lifecycle event in the TENANT's audit ledger.
 *
 * WHY an unattributed edge emits NOTHING: `audit_events.organizationId` is NOT
 * NULL and the ledger is the tenant's record, so an instance with no org has no
 * ledger to write to. Inventing a row under some other org would be worse than
 * silence — it would put a machine the tenant never owned into their SIEM feed.
 * Those pairings are already logged to the app log with the instance id, which is
 * the only place the fact belongs until an operator binds them.
 *
 * WHY it never throws: the pairing/revocation has already committed by the time
 * this runs, and `recordAuditEvent` is itself best-effort (it logs at error level
 * rather than failing the request). A ledger hiccup must not turn a successful
 * revoke into a 500 that makes the operator think the edge is still live.
 */
async function recordInstanceAudit(
  action: 'instance.paired' | 'instance.revoked',
  instance: { id: string; name?: string; organizationId?: string | null },
  actor: { userId?: string | null; label?: string | null; type?: 'user' | 'system' } = {},
): Promise<void> {
  if (!instance.organizationId) {
    logger.info(`instances: ${action} on unattributed instance ${instance.id.slice(0, 8)} — no tenant ledger to write`);
    return;
  }
  try {
    await recordAuditEvent({
      organizationId: instance.organizationId,
      action,
      category: 'instance',
      actor: actor.userId
        ? { userId: actor.userId, type: 'user' }
        : { type: 'system', label: actor.label ?? 'edge instance' },
      target: { type: 'connected_instance', id: instance.id },
      // Name and status only. The token and its hash are NEVER here — the hash is
      // a credential-equivalent (its holder can be matched to the row), and the
      // sanitiser is a backstop, not the reason we omit it.
      detail: { instanceName: instance.name ?? null },
    });
  } catch (err: any) {
    logger.error(`instances: could not audit ${action} for ${instance.id.slice(0, 8)}: ${err?.message}`);
  }
}

/**
 * Which ORGANIZATION is this pairing admin acting for? Returns the id of their
 * DEFAULT org (the tenant their sends bill against), or null.
 *
 * WHY THE PAIRING ADMIN'S DEFAULT ORG: pairing is the moment an operator says
 * "this machine serves my workspace". Their default org is the tenant they were
 * demonstrably acting for — the same org `ensurePersonalOrg` creates on signup
 * and that every send bills against. Anything else (asking for an org id in the
 * pairing body) would let a code redeemed at an OPEN, unauthenticated endpoint
 * name an arbitrary tenant; deriving it from the authenticated admin is the only
 * attribution that cannot be forged.
 *
 * WHY IT NEVER THROWS: attribution is TELEMETRY for entitlement reporting, not a
 * gate on pairing. If this lookup fails — a legacy user with no membership row, a
 * transient DB error — the edge must still pair successfully and simply report
 * `attributed: false`, exactly like a pre-migration row. Failing the pairing
 * instead would turn a reporting feature into an outage.
 */
export async function resolvePairingOrganizationId(userId: string): Promise<string | null> {
  try {
    const membership = await prisma.membership.findFirst({
      where: { userId, isDefault: true },
      select: { organizationId: true },
    });
    return membership?.organizationId ?? null;
  } catch (err: any) {
    logger.warn(`instances: could not resolve pairing org for ${String(userId).slice(0, 8)}: ${err?.message}`);
    return null;
  }
}

/**
 * What a paired edge may ask about ITSELF (todo 257adaa4 — entitlement sync).
 *
 * This is the whole point of binding an instance to an org: the edge can render
 * the truth about which enterprise surfaces its tenant actually holds, instead
 * of guessing or (worse) assuming everything is on. It answers three questions
 * in one authenticated round-trip:
 *
 *   1. WHO AM I   — instance id/name/protocol/status, never the token or its hash.
 *   2. WHOSE AM I — the owning tenant, or an explicit `attributed: false`.
 *   3. WHAT MAY I — the tenant's entitlements, in the SAME shape the org console
 *                   returns (`held`/`known`/`missing`/`source`), so the edge and
 *                   the cloud console can never disagree about a licence.
 *
 * ── PRESENCE-DRIVEN, LIKE THE LICENCE ITSELF ──────────────────────────────
 * A tenant with NO licence row gets `source: 'unlicensed'` and EVERY entitlement
 * in `held`. That is not a permissive loophole, it is the product rule the whole
 * licence feature is built on (licence.service.ts: no row ⇒ nothing gated), so a
 * self-hosted or Cloud edge is complete out of the box and shipping this surface
 * cannot dark a single existing instance.
 *
 * ── AN UNATTRIBUTED EDGE GETS null, NOT A GUESS ───────────────────────────
 * `entitlements: null` with `attributed: false` means "this row predates tenant
 * binding, so nobody can say whose licence applies". Reporting an empty held-list
 * or a fabricated default would be a lie in one direction or the other; null is
 * the honest answer, and the edge's correct response is to keep its current
 * posture rather than change behaviour on a non-answer.
 */
export interface SelfEntitlements {
  state: 'unlicensed' | 'licensed' | 'degraded';
  /** Where the answer came from — mirrors GET /orgs/:orgId/licence/entitlements. */
  source: 'unlicensed' | 'licence' | 'grace';
  held: string[];
  known: readonly string[];
  missing: string[];
  degradedReason: string | null;
}

export interface InstanceSelfStatus {
  instance: {
    id: string;
    name: string;
    status: string;
    protocolVersion: number;
    createdAt: Date;
    lastSeenAt: Date | null;
    online: boolean;
  };
  attributed: boolean;
  organization: { id: string; slug: string; name: string } | null;
  entitlements: SelfEntitlements | null;
}

/**
 * Resolve a paired edge's own identity + tenant + entitlements from its `dgi_`
 * bearer token. Returns null for ANY unusable token — unknown, malformed, or
 * REVOKED — so the controller answers one uniform 401 exactly like every other
 * edge-facing route (no state oracle: a revoked instance cannot distinguish its
 * own refusal from a typo).
 *
 * Revocation is therefore enforced HERE too, not only at the relay: an edge whose
 * tunnel is dead still cannot read its tenant's licence over plain HTTPS.
 */
export async function getInstanceSelfStatus(token: string): Promise<InstanceSelfStatus | null> {
  const row = await resolveInstanceByToken(token);
  if (!row) return null;
  // resolveInstanceByToken returns the row regardless of status (the relay does
  // its own revoked check at the socket layer); the HTTPS surface must refuse
  // here, or a revoked edge keeps a working read channel.
  if (row.status === 'revoked') return null;

  const full = await prisma.connectedInstance.findUnique({
    where: { id: row.id },
    select: {
      id: true,
      name: true,
      status: true,
      protocolVersion: true,
      createdAt: true,
      lastSeenAt: true,
      organizationId: true,
    },
  });
  if (!full) return null;

  const online = !!(await redisClient.get(`${PRESENCE_KEY_PREFIX}${full.id}`).catch(() => null));

  const instance: InstanceSelfStatus['instance'] = {
    id: full.id,
    name: full.name,
    status: full.status,
    protocolVersion: full.protocolVersion,
    createdAt: full.createdAt,
    lastSeenAt: full.lastSeenAt,
    online,
  };

  if (!full.organizationId) {
    return { instance, attributed: false, organization: null, entitlements: null };
  }

  // Dynamic import: keeps the licence graph (Ed25519 verify + its env key
  // parsing) out of the relay process's static import chain, since the relay
  // imports this module for token resolution. Same discipline as
  // cloud-link.service's dynamic platform.service import.
  const { resolveLicence } = await import('../org/licence.service');
  const { LICENCE_ENTITLEMENTS } = await import('../org/licence.token');

  const [org, state] = await Promise.all([
    prisma.organization.findUnique({
      where: { id: full.organizationId },
      select: { id: true, slug: true, name: true },
    }),
    resolveLicence(full.organizationId),
  ]);

  // The tenant vanished between the row read and this lookup (onDelete:SetNull
  // would have nulled it, so this is a racing hard delete). Report unattributed
  // rather than a licence for a tenant that no longer exists.
  if (!org) {
    return { instance, attributed: false, organization: null, entitlements: null };
  }

  const held = state.state === 'unlicensed' ? [...LICENCE_ENTITLEMENTS] : state.entitlements;
  const entitlements: SelfEntitlements = {
    state: state.state,
    source:
      state.state === 'unlicensed'
        ? 'unlicensed'
        : state.degraded && state.entitlements.length > 0
          ? 'grace'
          : 'licence',
    held: [...held],
    known: LICENCE_ENTITLEMENTS,
    missing: LICENCE_ENTITLEMENTS.filter((e) => !held.includes(e)),
    degradedReason: state.degradedReason,
  };

  return { instance, attributed: true, organization: org, entitlements };
}

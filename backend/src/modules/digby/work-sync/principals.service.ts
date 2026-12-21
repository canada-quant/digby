/**
 * AGT-8 — resolve a user's source PRINCIPALS (docs/WORK_SYNC.md "Who can see what").
 *
 * A member's org results are filtered by the principals of THEIR OWN connected
 * accounts — never an address they typed, never the admin's:
 *   - Microsoft: GET /me (object id, mail, userPrincipalName), the tenant id
 *     (the access token's `tid`, else GET /organization), and transitive group
 *     ids from GET /me/transitiveMemberOf (User.Read is enough for the
 *     signed-in user's own memberships; non-group directory objects are skipped);
 *   - Google: the connected account's address (verified at connect time),
 *     its Workspace domain, and Google Groups from the Admin SDK Directory API
 *     (groups.list?userKey=, nested groups followed) — only where an org
 *     source's admin granted admin.directory.group.readonly for that domain.
 *
 * FAIL CLOSED:
 *   - no connected account for a provider → no principals for it → no org
 *     results from that provider's sources;
 *   - the identity call fails → same (no identity, no org results);
 *   - only the GROUP lookup fails → direct user / email / tenant / domain
 *     principals only — never "everything".
 *
 * Cached per user for WORK_SYNC_LIMITS.principalTtlMs (10 min) in Redis with an
 * in-process fallback; purgePrincipalCache drops it (disconnect, org removal,
 * account deletion). The cache holds principal strings only — no tokens.
 * Logs carry user ids and counts, never addresses.
 */

import prisma from '../../../config/database';
import logger from '../../../utils/logger';
import { graphRequest } from '../microsoft/graph-client';
import { principalsForEnterprise, principalsForGoogle, principalsForMicrosoft, normalizeEmail, emailDomain, orgDomain, type EnterpriseIdentity, type MicrosoftIdentity, type GoogleIdentity } from './acl';
import { tenantFromAccessToken, directoryGroupsOf } from './providers';
import { googleDirectoryGranted } from './work-sync-scopes';
import { ENTERPRISE_TOKEN_PROVIDERS, WORK_SYNC_LIMITS, type EnterpriseTokenProvider, type WorkSyncProvider } from './work-sync-config';

export type GroupLookup = 'ok' | 'failed' | 'not_available' | 'not_needed';
export type IdentityState = 'ok' | 'no_identity';

export interface ResolvedPrincipals {
  principals: string[];
  microsoft: { identity: IdentityState; groups: GroupLookup };
  google: { identity: IdentityState; groups: GroupLookup };
  resolvedAt: number;
}

export interface PrincipalDeps {
  /** The user's Microsoft token (null = no connection / refresh failed). */
  microsoftToken(userId: string): Promise<string | null>;
  /** The user's connected Google accounts (address + label). */
  googleAccounts(userId: string): Promise<Array<{ email: string | null; label: string }>>;
  /** A token able to read Directory groups for `domain` (an org source admin's), or null. */
  directoryToken(domain: string): Promise<string | null>;
  /** Verified identity for an enterprise SaaS connector (Jira/Confluence/Notion/Linear), or null if unconnected/failed. */
  enterpriseIdentity?(userId: string, provider: EnterpriseTokenProvider): Promise<EnterpriseIdentity | null>;
  /** Which providers have org sources at all (no org source = no lookup). */
  orgProviders(): Promise<Set<WorkSyncProvider>>;
  cacheGet(key: string): Promise<string | null>;
  cacheSet(key: string, value: string, ttlSec: number): Promise<void>;
  cacheDel(key: string): Promise<void>;
  now(): number;
}

const memCache = new Map<string, { value: string; until: number }>();
const KEY = (userId: string) => `worksync:principals:v1:${userId}`;

const defaultDeps: PrincipalDeps = {
  async microsoftToken(userId) {
    try {
      const { getValidMicrosoftToken } = await import('../microsoft/token-manager');
      const r = await getValidMicrosoftToken(userId);
      return r.ok ? r.token : null;
    } catch { return null; }
  },
  async googleAccounts(userId) {
    try {
      const rows = await (prisma as any).googleOAuthToken.findMany({ where: { userId }, select: { email: true, label: true } });
      return rows as Array<{ email: string | null; label: string }>;
    } catch { return []; }
  },
  async directoryToken(domain) {
    try {
      const sources = await prisma.workSyncSource.findMany({
        where: { kind: 'org', provider: 'google', tenantKey: domain, status: { in: ['active', 'paused'] } },
        select: { ownerUserId: true, googleLabel: true },
        take: 5,
      });
      const { getValidToken } = await import('../google/token-manager');
      for (const s of sources) {
        const row = await (prisma as any).googleOAuthToken.findFirst({ where: { userId: s.ownerUserId, ...(s.googleLabel ? { label: s.googleLabel } : {}) }, select: { scopes: true, label: true } });
        if (!row || !googleDirectoryGranted(row.scopes)) continue;
        const t = await getValidToken(s.ownerUserId, row.label);
        if (t) return t;
      }
      return null;
    } catch { return null; }
  },
  async enterpriseIdentity(userId, provider) {
    try {
      const { loadEnterpriseConnectorMeta, loadEnterpriseConnectorToken, verifyEnterpriseIdentity } = await import('./enterprise-providers');
      const [token, meta] = await Promise.all([
        loadEnterpriseConnectorToken(userId, provider),
        loadEnterpriseConnectorMeta(userId, provider),
      ]);
      if (!token) return null;
      if ((provider === 'jira' || provider === 'confluence') && !meta.baseUrl) return null;
      return await verifyEnterpriseIdentity(provider, token, meta.baseUrl);
    } catch (err: any) {
      logger.warn(`work-sync: ${provider} identity read failed for userId=${userId} (${String(err?.message ?? err).slice(0, 60)}) — no ${provider} org results`);
      return null;
    }
  },
  async orgProviders() {
    try {
      const rows = await prisma.workSyncSource.findMany({ where: { kind: 'org' }, select: { provider: true }, distinct: ['provider'] });
      return new Set(rows.map((r) => r.provider as WorkSyncProvider));
    } catch { return new Set(); }
  },
  async cacheGet(key) {
    try {
      const redis = (await import('../../../config/redis')).default as any;
      const v = await redis.get(key);
      if (typeof v === 'string') return v;
    } catch { /* fall through to memory */ }
    const m = memCache.get(key);
    return m && m.until > Date.now() ? m.value : null;
  },
  async cacheSet(key, value, ttlSec) {
    memCache.set(key, { value, until: Date.now() + ttlSec * 1000 });
    try {
      const redis = (await import('../../../config/redis')).default as any;
      await redis.setEx(key, ttlSec, value);
    } catch { /* memory copy stands */ }
  },
  async cacheDel(key) {
    memCache.delete(key);
    try {
      const redis = (await import('../../../config/redis')).default as any;
      await redis.del(key);
    } catch { /* memory copy already gone */ }
  },
  now: () => Date.now(),
};

let deps: PrincipalDeps = defaultDeps;
/** Tests only. */
export function __setPrincipalDepsForTests(d: Partial<PrincipalDeps> | null): void {
  deps = d ? { ...defaultDeps, ...d } : defaultDeps;
  memCache.clear();
}

async function microsoftIdentity(userId: string): Promise<{ id: MicrosoftIdentity | null; groups: GroupLookup }> {
  const token = await deps.microsoftToken(userId);
  if (!token) return { id: null, groups: 'not_needed' };
  let me: any;
  try {
    me = await graphRequest(token, '/me', { operation: 'profile read', query: { $select: 'id,mail,userPrincipalName' }, maxRetries: 1 });
  } catch (err: any) {
    logger.warn(`work-sync: Microsoft identity read failed for userId=${userId} (${String(err?.status ?? '')} ${String(err?.code ?? '').slice(0, 40)}) — no Microsoft org results`);
    return { id: null, groups: 'not_needed' };
  }
  if (!me?.id) return { id: null, groups: 'not_needed' };
  let tenantId = tenantFromAccessToken(token);
  if (!tenantId) {
    try {
      const org: any = await graphRequest(token, '/organization', { operation: 'tenant read', query: { $select: 'id' }, maxRetries: 1 });
      tenantId = typeof org?.value?.[0]?.id === 'string' ? org.value[0].id : null;
    } catch { tenantId = null; }
  }
  let groups: string[] | null = [];
  let state: GroupLookup = 'ok';
  try {
    let next: string | undefined = '/me/transitiveMemberOf';
    let first = true;
    for (let pages = 0; next && pages < 20 && groups.length < WORK_SYNC_LIMITS.groupsMax; pages++) {
      const page: any = await graphRequest(token, next, { operation: 'group membership read', query: first ? { $select: 'id' } : undefined, maxRetries: 1 });
      first = false;
      for (const o of Array.isArray(page?.value) ? page.value : []) {
        if (String(o?.['@odata.type'] ?? '') === '#microsoft.graph.group' && typeof o?.id === 'string') groups.push(o.id);
      }
      next = typeof page?.['@odata.nextLink'] === 'string' ? page['@odata.nextLink'] : undefined;
    }
  } catch (err: any) {
    groups = null; // direct grants only — never everything
    state = 'failed';
    logger.warn(`work-sync: Microsoft group lookup failed for userId=${userId} (${String(err?.status ?? '')}) — direct grants only`);
  }
  const emails = [me.mail, me.userPrincipalName].map(normalizeEmail).filter((e): e is string => !!e);
  return { id: { oid: String(me.id), emails, tenantId, groups }, groups: state };
}

async function googleIdentity(userId: string): Promise<{ id: GoogleIdentity | null; groups: GroupLookup }> {
  const accounts = await deps.googleAccounts(userId);
  const emails = [...new Set(accounts.map((a) => normalizeEmail(a.email)).filter((e): e is string => !!e))];
  if (!emails.length) return { id: null, groups: 'not_needed' };
  const groups = new Set<string>();
  let state: GroupLookup = 'not_available';
  for (const email of emails) {
    const domain = orgDomain(emailDomain(email));
    if (!domain) continue;
    const token = await deps.directoryToken(domain);
    if (!token) continue;
    try {
      // Direct memberships, then the groups those groups belong to (nested), bounded.
      let frontier = [email];
      const seen = new Set<string>([email]);
      for (let depth = 0; depth < 4 && frontier.length && groups.size < WORK_SYNC_LIMITS.groupsMax; depth++) {
        const nextFrontier: string[] = [];
        for (const key of frontier.slice(0, 50)) {
          for (const g of await directoryGroupsOf(token, key)) {
            if (seen.has(g)) continue;
            seen.add(g);
            groups.add(g);
            nextFrontier.push(g);
          }
        }
        frontier = nextFrontier;
      }
      if (state !== 'failed') state = 'ok';
    } catch (err: any) {
      state = 'failed';
      logger.warn(`work-sync: Google group lookup failed for userId=${userId} (${String(err?.status ?? '')}) — direct grants only`);
    }
  }
  return { id: { emails, groups: state === 'ok' ? [...groups] : state === 'failed' ? null : [] }, groups: state };
}

/**
 * The requester's principals for org-source retrieval. Never throws: any
 * failure narrows (fail closed). Personal sources do not use principals —
 * retrieval matches them on the owner's user id.
 */
export async function resolvePrincipals(userId: string, opts: { fresh?: boolean } = {}): Promise<ResolvedPrincipals> {
  const empty: ResolvedPrincipals = { principals: [], microsoft: { identity: 'no_identity', groups: 'not_needed' }, google: { identity: 'no_identity', groups: 'not_needed' }, resolvedAt: deps.now() };
  if (!userId) return empty;
  if (!opts.fresh) {
    const hit = await deps.cacheGet(KEY(userId)).catch(() => null);
    if (hit) {
      try {
        const v = JSON.parse(hit) as ResolvedPrincipals;
        if (Array.isArray(v?.principals) && deps.now() - Number(v.resolvedAt) < WORK_SYNC_LIMITS.principalTtlMs) return v;
      } catch { /* re-resolve */ }
    }
  }
  try {
    const providers = await deps.orgProviders();
    if (!providers.size) return empty; // no org source anywhere: nothing to resolve, nothing to cache
    const out: ResolvedPrincipals = { ...empty, microsoft: { ...empty.microsoft }, google: { ...empty.google } };
    const all = new Set<string>();
    if (providers.has('microsoft')) {
      const ms = await microsoftIdentity(userId);
      if (ms.id) { out.microsoft = { identity: 'ok', groups: ms.groups }; for (const p of principalsForMicrosoft(ms.id)) all.add(p); }
    }
    if (providers.has('google')) {
      const gw = await googleIdentity(userId);
      if (gw.id) { out.google = { identity: 'ok', groups: gw.groups }; for (const p of principalsForGoogle(gw.id)) all.add(p); }
    }
    for (const ep of ENTERPRISE_TOKEN_PROVIDERS) {
      if (!providers.has(ep)) continue;
      const resolveEnt = deps.enterpriseIdentity ?? defaultDeps.enterpriseIdentity;
      if (!resolveEnt) continue;
      const eid = await resolveEnt(userId, ep).catch(() => null);
      if (eid) {
        for (const p of principalsForEnterprise(ep, eid)) all.add(p);
      }
    }
    out.principals = [...all].sort();
    out.resolvedAt = deps.now();
    await deps.cacheSet(KEY(userId), JSON.stringify(out), Math.ceil(WORK_SYNC_LIMITS.principalTtlMs / 1000)).catch(() => {});
    logger.info(`work-sync: resolved ${out.principals.length} principal(s) for userId=${userId} (ms ${out.microsoft.identity}/${out.microsoft.groups}, google ${out.google.identity}/${out.google.groups})`);
    return out;
  } catch (err: any) {
    logger.warn(`work-sync: principal resolution failed for userId=${userId} — no org results (${String(err?.message ?? err).slice(0, 80)})`);
    return empty;
  }
}

/** Drop a user's cached principals (disconnect, removal from an org, account deletion). */
export async function purgePrincipalCache(userId: string): Promise<void> {
  if (!userId) return;
  await deps.cacheDel(KEY(userId)).catch(() => {});
}

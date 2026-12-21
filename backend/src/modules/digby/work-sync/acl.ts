/**
 * AGT-8 — the PERMISSION MODEL's pure core (docs/WORK_SYNC.md "Permission model").
 *
 * Two halves that must speak the same language:
 *   1. an item's ACL SNAPSHOT — the provider's per-file permissions turned
 *      into principal strings (principalsFromGraphPermissions /
 *      principalsFromDrivePermissions), stored in work_sync_item_principals;
 *   2. a user's PRINCIPALS — their own verified source identity turned into
 *      the same strings (principalsForIdentity), resolved by
 *      principals.service.ts and matched INSIDE the retrieval SQL.
 *
 * PRINCIPALS are provider-scoped on purpose. A Google grant to
 * alice@contoso.com matches only a user whose CONNECTED GOOGLE account is
 * alice@contoso.com — never their Microsoft UPN, and never an address typed
 * into Digby. Cross-provider email matching would let anyone who can create an
 * account with that address on the other provider read the file.
 *
 *   ms:user:<entra object id>   ms:email:<address>   ms:group:<entra group id>   ms:tenant:<tenant id>
 *   gw:email:<address>          gw:group:<group address>                       gw:domain:<workspace domain>
 *
 * ANYONE-WITH-LINK / ORGANISATION LINKS (the decision a reviewer must weigh):
 * a link that anyone can open is treated as visible to org members ONLY within
 * the source's OWN tenant (Microsoft) or Workspace domain (Google) — never to
 * everyone on the Digby instance, and never across tenants. A consumer source
 * (personal Microsoft account tenant, gmail.com) has no tenant to scope to, so
 * its links grant nothing (fail closed). The admin can turn links off entirely
 * (permission mode `exclude_links`) or keep only grants that name a person
 * (`direct_only`).
 *
 * FAIL CLOSED everywhere: an expired grant, a deleted account, an identity the
 * snapshot cannot express (a SharePoint site group other than the owning
 * Microsoft 365 group's Members / Owners) grants NOTHING and is counted in
 * `unresolved` so Admin → Work sources can say so.
 *
 * Pure leaf: imports only the config leaf.
 */

import type { EnterpriseTokenProvider, PermissionMode } from './work-sync-config';

/** The personal-Microsoft-account (MSA) tenant: never a tenant principal — it would match every consumer account. */
export const MSA_TENANT_ID = '9188040d-6c67-4c5b-b112-36a304b66dad';

/** Consumer mail domains: never a domain principal (a gmail.com "domain" would be everyone). */
export const CONSUMER_DOMAINS: ReadonlySet<string> = new Set([
  'gmail.com', 'googlemail.com', 'outlook.com', 'hotmail.com', 'live.com', 'msn.com', 'yahoo.com', 'icloud.com', 'me.com', 'aol.com', 'proton.me', 'protonmail.com',
]);

const EMAIL_RE = /^[^\s@]{1,64}@[a-z0-9.-]{1,253}\.[a-z]{2,}$/;
const ID_RE = /^[A-Za-z0-9!._-]{1,200}$/;

export function normalizeEmail(e: unknown): string | null {
  const s = String(e ?? '').trim().toLowerCase();
  return EMAIL_RE.test(s) ? s : null;
}
function normId(v: unknown): string | null {
  const s = String(v ?? '').trim();
  return s && ID_RE.test(s) ? s.toLowerCase() : null;
}
export function emailDomain(email: string): string | null {
  const at = email.lastIndexOf('@');
  return at > 0 ? email.slice(at + 1) : null;
}
/** A Workspace / tenant domain that may carry a domain principal (not a consumer domain). */
export function orgDomain(d: unknown): string | null {
  const s = String(d ?? '').trim().toLowerCase();
  if (!s || !/^[a-z0-9.-]{1,253}\.[a-z]{2,}$/.test(s) || CONSUMER_DOMAINS.has(s)) return null;
  return s;
}

export const P = Object.freeze({
  msUser: (oid: string) => `ms:user:${oid}`,
  msEmail: (e: string) => `ms:email:${e}`,
  msGroup: (id: string) => `ms:group:${id}`,
  msTenant: (tid: string) => `ms:tenant:${tid}`,
  gwEmail: (e: string) => `gw:email:${e}`,
  gwGroup: (e: string) => `gw:group:${e}`,
  gwDomain: (d: string) => `gw:domain:${d}`,
  // Enterprise SaaS connectors (SOTA Phase 5C — strictly provider-scoped, zero cross-provider email matching)
  jiraUser: (id: string) => `jira:user:${id}`,
  jiraEmail: (e: string) => `jira:email:${e}`,
  jiraGroup: (g: string) => `jira:group:${g}`,
  jiraProject: (key: string) => `jira:project:${key}`,
  confUser: (id: string) => `conf:user:${id}`,
  confEmail: (e: string) => `conf:email:${e}`,
  confGroup: (g: string) => `conf:group:${g}`,
  confSpace: (key: string) => `conf:space:${key}`,
  notionUser: (id: string) => `notion:user:${id}`,
  notionEmail: (e: string) => `notion:email:${e}`,
  notionWorkspace: (id: string) => `notion:workspace:${id}`,
  linearUser: (id: string) => `linear:user:${id}`,
  linearEmail: (e: string) => `linear:email:${e}`,
  linearTeam: (id: string) => `linear:team:${id}`,
  linearOrg: (id: string) => `linear:org:${id}`,
});

/** A Microsoft tenant id that may carry a tenant principal (a GUID, never the consumer tenant). */
export function orgTenant(tid: unknown): string | null {
  const s = String(tid ?? '').trim().toLowerCase();
  if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/.test(s) || s === MSA_TENANT_ID) return null;
  return s;
}

export interface AclEntry { principal: string; role: string | null }
export interface AclSnapshot {
  entries: AclEntry[];
  /** Grants that could not be expressed — they grant nothing. */
  unresolved: number;
}

class Builder {
  private map = new Map<string, string | null>();
  unresolved = 0;
  add(principal: string | null, role: string | null): void {
    if (!principal) return;
    const rank = (r: string | null) => (r === 'owner' ? 3 : r === 'write' || r === 'writer' || r === 'organizer' || r === 'fileOrganizer' ? 2 : 1);
    const prev = this.map.get(principal);
    if (prev === undefined || rank(role) > rank(prev ?? null)) this.map.set(principal, role);
  }
  done(): AclSnapshot {
    return { entries: [...this.map].map(([principal, role]) => ({ principal, role })).sort((a, b) => a.principal.localeCompare(b.principal)), unresolved: this.unresolved };
  }
}

function expired(at: unknown, now: number): boolean {
  if (typeof at !== 'string' || !at) return false;
  if (at.startsWith('0001-01-01')) return false; // DateTime.MinValue = no expiry (Graph)
  const t = Date.parse(at);
  return Number.isFinite(t) && t <= now;
}

// ── Microsoft Graph (driveItem /permissions) ─────────────────────────────────

export interface GraphAclContext {
  mode: PermissionMode;
  /** The source identity's tenant id — scope for anonymous / organization links. */
  tenantKey: string | null;
  /** The drive's owner when it is a Microsoft 365 group (a group-connected SharePoint site). */
  driveOwnerGroupId?: string | null;
  now?: number;
}

/** "i:0#.f|membership|alice@contoso.com" → "alice@contoso.com". */
function emailFromLoginName(login: unknown): string | null {
  const s = String(login ?? '');
  const m = s.match(/\|([^|]+@[^|]+)$/);
  return normalizeEmail(m ? m[1] : s);
}

function graphRole(p: any): string | null {
  const roles: string[] = Array.isArray(p?.roles) ? p.roles.map((r: unknown) => String(r)) : [];
  if (roles.includes('owner')) return 'owner';
  if (roles.includes('write')) return 'write';
  if (roles.includes('read')) return 'read';
  return roles[0] ?? null;
}

function addGraphIdentitySet(b: Builder, set: any, role: string | null, ctx: GraphAclContext): void {
  if (!set || typeof set !== 'object') return;
  let named = false;
  const user = set.user;
  if (user && typeof user === 'object') {
    const oid = normId(user.id);
    if (oid) { b.add(P.msUser(oid), role); named = true; }
    const email = normalizeEmail(user.email);
    if (email) { b.add(P.msEmail(email), role); named = true; }
  }
  const siteUser = set.siteUser;
  if (siteUser && typeof siteUser === 'object') {
    const email = emailFromLoginName(siteUser.loginName);
    if (email) { b.add(P.msEmail(email), role); named = true; }
  }
  const group = set.group;
  if (group && typeof group === 'object') {
    named = true;
    const gid = normId(group.id);
    if (ctx.mode !== 'direct_only') {
      if (gid) b.add(P.msGroup(gid), role); else b.unresolved += 1;
    }
  }
  const siteGroup = set.siteGroup;
  if (siteGroup && typeof siteGroup === 'object' && !named && ctx.mode !== 'direct_only') {
    // SharePoint site groups have no Graph v1 membership API. The owning
    // Microsoft 365 group's "<site> Members" / "<site> Owners" groups map to
    // that group; any other site group (Visitors, custom, localized names)
    // grants nothing — fail closed, counted as unresolved.
    const owner = normId(ctx.driveOwnerGroupId);
    const name = String(siteGroup.loginName || siteGroup.displayName || '').trim();
    if (owner && /\b(members|owners)$/i.test(name)) b.add(P.msGroup(owner), role);
    else b.unresolved += 1;
  }
}

/**
 * A driveItem's permission collection → its ACL snapshot. `perms` is the
 * `value` array of GET /drives/{id}/items/{id}/permissions — the caller pages it.
 * The connecting identity must be an owner of the item / library to see every
 * grant (Graph returns a non-owner only the grants that apply to the caller);
 * a narrower snapshot only ever hides files (fail closed).
 */
export function principalsFromGraphPermissions(perms: readonly any[], ctx: GraphAclContext): AclSnapshot {
  const b = new Builder();
  const now = ctx.now ?? Date.now();
  const tenant = orgTenant(ctx.tenantKey);
  for (const p of perms ?? []) {
    if (!p || typeof p !== 'object') continue;
    if (expired(p.expirationDateTime, now)) continue;
    const role = graphRole(p);
    const link = p.link && typeof p.link === 'object' ? p.link : null;
    if (link) {
      const scope = String(link.scope ?? 'anonymous').toLowerCase();
      if (scope === 'existingaccess') continue; // grants nothing new
      if (scope === 'users') {
        // A "specific people" link names its people — they are direct grants in every mode.
        for (const set of Array.isArray(p.grantedToIdentitiesV2) ? p.grantedToIdentitiesV2 : Array.isArray(p.grantedToIdentities) ? p.grantedToIdentities : []) {
          addGraphIdentitySet(b, set, role, { ...ctx, mode: ctx.mode === 'direct_only' ? 'direct_only' : 'standard' });
        }
        continue;
      }
      // anonymous / organization: anyone (in the org) who holds the link.
      if (ctx.mode !== 'standard') continue;
      if (tenant) b.add(P.msTenant(tenant), role);
      else b.unresolved += 1; // a consumer drive has no tenant to scope the link to
      continue;
    }
    const v2 = p.grantedToV2 ?? p.grantedTo;
    if (v2) addGraphIdentitySet(b, v2, role, ctx);
    for (const set of Array.isArray(p.grantedToIdentitiesV2) ? p.grantedToIdentitiesV2 : Array.isArray(p.grantedToIdentities) ? p.grantedToIdentities : []) {
      addGraphIdentitySet(b, set, role, ctx);
    }
    // An invitation not redeemed yet: the invited address.
    if (!v2 && p.invitation && typeof p.invitation === 'object') {
      const email = normalizeEmail(p.invitation.email);
      if (email) b.add(P.msEmail(email), role);
    }
  }
  return b.done();
}

// ── Google Drive (permissions.list) ──────────────────────────────────────────

export interface DriveAclContext {
  mode: PermissionMode;
  /** The source's Workspace domain — scope for anyone-with-link. */
  tenantKey: string | null;
  now?: number;
}

/** A Drive file's permission list → its ACL snapshot (permissions.list `permissions`, paged by the caller). */
export function principalsFromDrivePermissions(perms: readonly any[], ctx: DriveAclContext): AclSnapshot {
  const b = new Builder();
  const now = ctx.now ?? Date.now();
  const sourceDomain = orgDomain(ctx.tenantKey);
  for (const p of perms ?? []) {
    if (!p || typeof p !== 'object') continue;
    if (p.deleted === true) continue;
    if (expired(p.expirationTime, now)) continue;
    if (p.view === 'published' || p.role === 'publishedReader') continue;
    const role = typeof p.role === 'string' ? p.role : null;
    const type = String(p.type ?? '');
    if (type === 'user') {
      const e = normalizeEmail(p.emailAddress);
      if (e) b.add(P.gwEmail(e), role); else b.unresolved += 1;
    } else if (type === 'group') {
      if (ctx.mode === 'direct_only') continue;
      const e = normalizeEmail(p.emailAddress);
      if (e) b.add(P.gwGroup(e), role); else b.unresolved += 1;
    } else if (type === 'domain') {
      if (ctx.mode === 'direct_only') continue;
      // allowFileDiscovery:false = "anyone in the domain WITH THE LINK" — a link.
      if (ctx.mode === 'exclude_links' && p.allowFileDiscovery === false) continue;
      const d = orgDomain(p.domain);
      if (d) b.add(P.gwDomain(d), role); else b.unresolved += 1;
    } else if (type === 'anyone') {
      if (ctx.mode !== 'standard') continue;
      if (sourceDomain) b.add(P.gwDomain(sourceDomain), role);
      else b.unresolved += 1;
    }
  }
  return b.done();
}

// ── A user's principals ──────────────────────────────────────────────────────

export interface MicrosoftIdentity {
  oid: string | null;
  emails: readonly string[];
  tenantId: string | null;
  /** Transitive group ids; null = the lookup failed or was not possible (direct grants only). */
  groups: readonly string[] | null;
}

export interface GoogleIdentity {
  emails: readonly string[];
  /** Group addresses (transitive); null = the lookup failed or is not consented (direct grants only). */
  groups: readonly string[] | null;
}

/** The principal strings a verified Microsoft identity holds. */
export function principalsForMicrosoft(id: MicrosoftIdentity | null): string[] {
  if (!id) return [];
  const out = new Set<string>();
  const oid = normId(id.oid);
  if (oid) out.add(P.msUser(oid));
  for (const e of id.emails) { const n = normalizeEmail(e); if (n) out.add(P.msEmail(n)); }
  const t = orgTenant(id.tenantId);
  if (t) out.add(P.msTenant(t));
  for (const g of id.groups ?? []) { const n = normId(g); if (n) out.add(P.msGroup(n)); }
  return [...out];
}

/** The principal strings a verified Google identity holds. */
export function principalsForGoogle(id: GoogleIdentity | null): string[] {
  if (!id) return [];
  const out = new Set<string>();
  for (const e of id.emails) {
    const n = normalizeEmail(e);
    if (!n) continue;
    out.add(P.gwEmail(n));
    const d = orgDomain(emailDomain(n));
    if (d) out.add(P.gwDomain(d));
  }
  for (const g of id.groups ?? []) { const n = normalizeEmail(g); if (n) out.add(P.gwGroup(n)); }
  return [...out];
}

/** Stable fingerprint of a snapshot (unchanged ACLs skip the rewrite). */
export function aclFingerprint(s: AclSnapshot): string {
  return s.entries.map((e) => `${e.principal}=${e.role ?? ''}`).join('|');
}

// ── Enterprise SaaS ACLs (Jira, Confluence, Notion, Linear — SOTA Phase 5C) ─

export interface EnterprisePermissionGrant {
  type: 'user' | 'email' | 'group' | 'scope' | 'link';
  id?: string | null;
  email?: string | null;
  role?: string | null;
  deleted?: boolean;
  expiredAt?: string | null;
}

export interface EnterpriseAclContext {
  mode: PermissionMode;
  tenantKey: string | null;
  now?: number;
}

function enterprisePrincipal(
  provider: EnterpriseTokenProvider,
  kind: 'user' | 'email' | 'group' | 'scope',
  value: string,
): string | null {
  if (kind === 'email') {
    const e = normalizeEmail(value);
    if (!e) return null;
    if (provider === 'jira') return P.jiraEmail(e);
    if (provider === 'confluence') return P.confEmail(e);
    if (provider === 'notion') return P.notionEmail(e);
    return P.linearEmail(e);
  }
  const id = normId(value);
  if (!id) return null;
  if (kind === 'user') {
    if (provider === 'jira') return P.jiraUser(id);
    if (provider === 'confluence') return P.confUser(id);
    if (provider === 'notion') return P.notionUser(id);
    return P.linearUser(id);
  }
  if (kind === 'group') {
    if (provider === 'jira') return P.jiraGroup(id);
    if (provider === 'confluence') return P.confGroup(id);
    if (provider === 'linear') return P.linearTeam(id);
    return null;
  }
  // scope = project / space / workspace / org
  if (provider === 'jira') return P.jiraProject(id);
  if (provider === 'confluence') return P.confSpace(id);
  if (provider === 'notion') return P.notionWorkspace(id);
  return P.linearOrg(id);
}

/**
 * Turn normalized enterprise connector grants into provider-scoped principals.
 * Fail-closed: expired, deleted, malformed, or disallowed-by-mode grants add nothing.
 */
export function principalsFromEnterprisePermissions(
  provider: EnterpriseTokenProvider,
  perms: readonly EnterprisePermissionGrant[],
  ctx: EnterpriseAclContext,
): AclSnapshot {
  const b = new Builder();
  const now = ctx.now ?? Date.now();
  for (const p of perms) {
    if (!p || p.deleted || expired(p.expiredAt, now)) continue;
    const role = typeof p.role === 'string' && p.role ? p.role.toLowerCase() : 'read';
    if (p.type === 'user') {
      const pr = p.id ? enterprisePrincipal(provider, 'user', p.id) : null;
      const em = p.email ? enterprisePrincipal(provider, 'email', p.email) : null;
      if (!pr && !em) { b.unresolved += 1; continue; }
      if (pr) b.add(pr, role);
      if (em) b.add(em, role);
    } else if (p.type === 'email') {
      const em = p.email ? enterprisePrincipal(provider, 'email', p.email) : null;
      if (em) b.add(em, role); else b.unresolved += 1;
    } else if (p.type === 'group') {
      if (ctx.mode === 'direct_only') continue;
      const pr = p.id ? enterprisePrincipal(provider, 'group', p.id) : null;
      if (pr) b.add(pr, role); else b.unresolved += 1;
    } else if (p.type === 'scope') {
      if (ctx.mode === 'direct_only') continue;
      const scopeId = p.id || ctx.tenantKey;
      const pr = scopeId ? enterprisePrincipal(provider, 'scope', scopeId) : null;
      if (pr) b.add(pr, role); else b.unresolved += 1;
    } else if (p.type === 'link') {
      if (ctx.mode !== 'standard') continue;
      const pr = ctx.tenantKey ? enterprisePrincipal(provider, 'scope', ctx.tenantKey) : null;
      if (pr) b.add(pr, role); else b.unresolved += 1;
    } else {
      b.unresolved += 1;
    }
  }
  return b.done();
}

export interface EnterpriseIdentity {
  accountId: string | null;
  emails: readonly string[];
  groups?: readonly string[];
  scopes?: readonly string[];
}

/** The provider-scoped principal strings a verified enterprise identity holds. */
export function principalsForEnterprise(
  provider: EnterpriseTokenProvider,
  id: EnterpriseIdentity | null,
): string[] {
  if (!id) return [];
  const out = new Set<string>();
  if (id.accountId) {
    const p = enterprisePrincipal(provider, 'user', id.accountId);
    if (p) out.add(p);
  }
  for (const e of id.emails) {
    const p = enterprisePrincipal(provider, 'email', e);
    if (p) out.add(p);
  }
  for (const g of id.groups ?? []) {
    const p = enterprisePrincipal(provider, 'group', g);
    if (p) out.add(p);
  }
  for (const s of id.scopes ?? []) {
    const p = enterprisePrincipal(provider, 'scope', s);
    if (p) out.add(p);
  }
  return [...out];
}

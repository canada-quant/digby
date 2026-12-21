/**
 * AGT-8 — sources: the personal "Sync my files" toggle, the admin's org
 * sources, the purge paths and the cron pass (docs/WORK_SYNC.md).
 *
 * Every payload here is the PUBLIC shape of a source — status, counts, the
 * error CODE, the rules — never its cursor, never a token, never a file name.
 */

import prisma from '../../../config/database';
import logger from '../../../utils/logger';
import { purgePrincipalCache } from './principals.service';
import { reapplyPathRules, requestRecrawl, runSource, type RunSummary } from './sync-engine';
import { googleDirectoryGranted, missingWorkSyncScopes, scopeLabel, WORK_SYNC_SCOPE_NEEDS, type ScopeNeed } from './work-sync-scopes';
import {
  WORK_SYNC_LIMITS, cleanPathRules, isEnterpriseTokenProvider, isPermissionMode, providerDisplayName, workSyncAvailable,
  type EnterpriseTokenProvider, type PermissionMode, type WorkSyncKind, type WorkSyncProvider,
} from './work-sync-config';
import {
  deleteEnterpriseConnectorToken, listEnterpriseConnectorMeta, listEnterpriseTargets,
  loadEnterpriseConnectorMeta, loadEnterpriseConnectorToken, safeEnterpriseOrigin,
  saveEnterpriseConnectorToken, verifyEnterpriseIdentity, type EnterpriseConnectorMeta,
} from './enterprise-providers';

export class WorkSyncError extends Error {
  constructor(public readonly status: number, public readonly code: string, message: string) {
    super(message);
    this.name = 'WorkSyncError';
  }
}

export interface SourceView {
  id: string;
  kind: WorkSyncKind;
  provider: WorkSyncProvider;
  name: string;
  status: string;
  phase: string;
  googleLabel: string | null;
  organizationId: string | null;
  includePaths: string[];
  excludePaths: string[];
  permissionMode: string;
  maxFileBytes: number;
  maxItems: number;
  itemCount: number;
  skippedCount: number;
  chunkCount: number;
  pendingCount: number;
  unresolvedGrants: number;
  lastSyncAt: Date | null;
  lastSuccessAt: Date | null;
  lastAclSweepAt: Date | null;
  lastError: string | null;
  lastErrorAt: Date | null;
  backoffUntil: Date | null;
  createdAt: Date;
}

export interface ScopeNeedView { scope: string; label: string; why: string; optional: boolean }

const viewNeed = (n: ScopeNeed): ScopeNeedView => ({ scope: n.scope, label: scopeLabel(n.scope), why: n.why, optional: n.optional === true });

async function toView(s: any): Promise<SourceView> {
  const pendingCount = await prisma.workSyncItem.count({ where: { sourceId: s.id, isFolder: false, needsContent: true } }).catch(() => 0);
  return {
    id: s.id, kind: s.kind, provider: s.provider, name: s.name, status: s.status, phase: s.phase,
    googleLabel: s.googleLabel ?? null, organizationId: s.organizationId ?? null,
    includePaths: s.includePaths ?? [], excludePaths: s.excludePaths ?? [], permissionMode: s.permissionMode,
    maxFileBytes: s.maxFileBytes, maxItems: s.maxItems,
    itemCount: s.itemCount, skippedCount: s.skippedCount, chunkCount: s.chunkCount, pendingCount, unresolvedGrants: s.unresolvedGrants,
    lastSyncAt: s.lastSyncAt, lastSuccessAt: s.lastSuccessAt, lastAclSweepAt: s.lastAclSweepAt,
    lastError: s.lastError, lastErrorAt: s.lastErrorAt, backoffUntil: s.backoffUntil, createdAt: s.createdAt,
  };
}

function refuseAirgap(): void {
  if (!workSyncAvailable()) throw new WorkSyncError(409, 'AIRGAP', 'Cloud file sync is off on this instance (air-gap mode).');
}

// ── Connections (read-only views of the existing integrations) ───────────────

async function microsoftConnection(userId: string): Promise<{ configured: boolean; connected: boolean; email: string | null; scopes: string[]; enabledFeatures: string[] }> {
  const { microsoftGraphConfigured } = await import('../microsoft/microsoft-config');
  const { microsoftFeatureView } = await import('../microsoft/microsoft-scopes');
  const row = await prisma.microsoftOAuthToken.findUnique({ where: { userId }, select: { email: true, scopes: true, disabledFeatures: true } });
  return {
    configured: microsoftGraphConfigured(),
    connected: !!row,
    email: row?.email ?? null,
    scopes: row?.scopes ?? [],
    enabledFeatures: row ? microsoftFeatureView(row.scopes ?? [], row.disabledFeatures ?? []).filter((f) => f.enabled).map((f) => f.id) : [],
  };
}

async function googleConnections(userId: string): Promise<{ configured: boolean; accounts: Array<{ label: string; email: string | null; scopes: string[] }> }> {
  const rows = await (prisma as any).googleOAuthToken.findMany({ where: { userId }, orderBy: { createdAt: 'asc' }, select: { label: true, email: true, scopes: true } });
  return { configured: !!(process.env.GOOGLE_OAUTH_CLIENT_ID && process.env.GOOGLE_OAUTH_CLIENT_SECRET), accounts: rows };
}

// ── Personal sources ─────────────────────────────────────────────────────────

export interface PersonalStatus {
  available: boolean;
  airgap: boolean;
  microsoft: {
    configured: boolean; connected: boolean; account: string | null; enabledFeatures: string[];
    source: SourceView | null; missingScopes: ScopeNeedView[]; requiredScopes: ScopeNeedView[];
  };
  google: {
    configured: boolean; accounts: Array<{ label: string; email: string | null }>;
    source: SourceView | null; missingScopes: ScopeNeedView[]; requiredScopes: ScopeNeedView[];
  };
  enterprise: Record<EnterpriseTokenProvider, EnterpriseConnectorMeta & { source: SourceView | null }>;
}

export async function personalStatus(userId: string): Promise<PersonalStatus> {
  const airgap = !workSyncAvailable();
  const [ms, gw, entMeta, sources] = await Promise.all([
    microsoftConnection(userId),
    googleConnections(userId),
    listEnterpriseConnectorMeta(userId),
    prisma.workSyncSource.findMany({ where: { ownerUserId: userId, kind: 'personal' } }),
  ]);
  const msSource = sources.find((s) => s.provider === 'microsoft') ?? null;
  const gwSource = sources.find((s) => s.provider === 'google') ?? null;
  const jiraSource = sources.find((s) => s.provider === 'jira') ?? null;
  const confSource = sources.find((s) => s.provider === 'confluence') ?? null;
  const notionSource = sources.find((s) => s.provider === 'notion') ?? null;
  const linearSource = sources.find((s) => s.provider === 'linear') ?? null;
  const gwAccount = gw.accounts.find((a) => a.label === gwSource?.googleLabel) ?? gw.accounts[0];
  // A pending consent that has since been granted resumes on its own (the cron picks it up; kick it now too).
  for (const s of [msSource, gwSource]) {
    if (s && s.status === 'needs_consent' && !airgap) void runSourceLocked(s.id).catch(() => {});
  }
  return {
    available: !airgap,
    airgap,
    microsoft: {
      configured: ms.configured, connected: ms.connected, account: ms.email, enabledFeatures: ms.enabledFeatures,
      source: msSource ? await toView(msSource) : null,
      missingScopes: ms.connected ? missingWorkSyncScopes('microsoft', 'personal', ms.scopes).map(viewNeed) : [],
      requiredScopes: WORK_SYNC_SCOPE_NEEDS.microsoft.personal.map(viewNeed),
    },
    google: {
      configured: gw.configured, accounts: gw.accounts.map((a) => ({ label: a.label, email: a.email })),
      source: gwSource ? await toView(gwSource) : null,
      missingScopes: gwAccount ? missingWorkSyncScopes('google', 'personal', gwAccount.scopes).map(viewNeed) : [],
      requiredScopes: WORK_SYNC_SCOPE_NEEDS.google.personal.map(viewNeed),
    },
    enterprise: {
      jira: { ...entMeta.jira, source: jiraSource ? await toView(jiraSource) : null },
      confluence: { ...entMeta.confluence, source: confSource ? await toView(confSource) : null },
      notion: { ...entMeta.notion, source: notionSource ? await toView(notionSource) : null },
      linear: { ...entMeta.linear, source: linearSource ? await toView(linearSource) : null },
    },
  };
}

/**
 * Turn "Sync my files" on (create or resume the personal source). Answers
 * needsConsent + the exact scopes (and why) when the connection lacks one —
 * the UI shows them and only then sends the user to the provider.
 */
export async function enablePersonal(
  userId: string,
  provider: WorkSyncProvider,
  label?: string | null,
  rawTarget?: OrgSourceInput['target'],
): Promise<{ source: SourceView; needsConsent: boolean; missingScopes: ScopeNeedView[] }> {
  refuseAirgap();
  let scopes: string[] = [];
  let googleLabel: string | null = null;
  let name = providerDisplayName(provider);
  let target: Record<string, string> | undefined;
  if (provider === 'microsoft') {
    name = 'OneDrive';
    const ms = await microsoftConnection(userId);
    if (!ms.configured) throw new WorkSyncError(409, 'NOT_CONFIGURED', 'Microsoft 365 is not set up on this instance.');
    if (!ms.connected) throw new WorkSyncError(409, 'NOT_CONNECTED', 'Connect Microsoft 365 first.');
    scopes = ms.scopes;
  } else if (provider === 'google') {
    const gw = await googleConnections(userId);
    const account = label ? gw.accounts.find((a) => a.label === label) : gw.accounts[0];
    if (!account) throw new WorkSyncError(409, 'NOT_CONNECTED', label ? `No connected Google account is labelled "${label}".` : 'Connect a Google account first.');
    scopes = account.scopes;
    googleLabel = account.label;
    name = `Google Drive (${account.label})`;
  } else {
    const [tok, meta] = await Promise.all([
      loadEnterpriseConnectorToken(userId, provider),
      loadEnterpriseConnectorMeta(userId, provider),
    ]);
    if (!tok) throw new WorkSyncError(409, 'NOT_CONNECTED', `Save your ${providerDisplayName(provider)} API token first.`);
    const mergedTarget: OrgSourceInput['target'] = {
      ...(meta.baseUrl ? { baseUrl: meta.baseUrl } : {}),
      ...(rawTarget ?? {}),
    };
    target = cleanTarget(provider, mergedTarget, { allowEmptyScopeForPersonal: true });
    if (provider === 'jira' && target.projectKey) name = `Jira · ${target.projectKey}`;
    else if (provider === 'confluence' && target.spaceKey) name = `Confluence · ${target.spaceKey}`;
    else name = providerDisplayName(provider);
  }
  const missing = missingWorkSyncScopes(provider, 'personal', scopes);
  const existing = await prisma.workSyncSource.findFirst({ where: { ownerUserId: userId, kind: 'personal', provider } });
  const status = missing.length ? 'needs_consent' : 'active';
  const row = existing
    ? await prisma.workSyncSource.update({
        where: { id: existing.id },
        data: {
          status,
          ...(googleLabel && googleLabel !== existing.googleLabel ? { googleLabel, name, phase: 'crawl', cursor: null, generation: { increment: 1 } } : {}),
          ...(target ? { target, name, phase: 'crawl', cursor: null, generation: { increment: 1 } } : {}),
          backoffUntil: null,
          consecutiveFailures: 0,
        },
      })
    : await prisma.workSyncSource.create({
        data: {
          kind: 'personal',
          provider,
          ownerUserId: userId,
          googleLabel,
          name,
          ...(target ? { target } : {}),
          status,
          maxItems: WORK_SYNC_LIMITS.maxItemsPersonal,
          maxFileBytes: WORK_SYNC_LIMITS.maxFileBytesDefault,
        },
      });
  logger.info(`work-sync: personal ${provider} source ${row.id} ${existing ? 'resumed' : 'created'} for userId=${userId} (${status})`);
  if (!missing.length) void runSourceLocked(row.id).catch(() => {});
  return { source: await toView(row), needsConsent: missing.length > 0, missingScopes: missing.map(viewNeed) };
}

// ── Enterprise SaaS Credentials (Jira, Confluence, Notion, Linear) ──────────

export async function saveEnterpriseCredential(
  userId: string,
  input: { provider: EnterpriseTokenProvider; token: string; baseUrl?: string | null },
): Promise<EnterpriseConnectorMeta & { scopesCount: number }> {
  refuseAirgap();
  const { provider, token } = input;
  const baseUrl = input.baseUrl ? input.baseUrl.trim() : null;
  if ((provider === 'jira' || provider === 'confluence') && !baseUrl) {
    throw new WorkSyncError(400, 'INVALID_TARGET', `${providerDisplayName(provider)} requires your Atlassian site URL (e.g. https://your-org.atlassian.net).`);
  }
  let verified;
  try {
    verified = await verifyEnterpriseIdentity(provider, token, baseUrl);
  } catch (err: any) {
    const status = Number(err?.status) === 401 || Number(err?.status) === 403 ? 400 : 502;
    throw new WorkSyncError(status, 'PROVIDER_AUTH_FAILED', `Could not verify ${providerDisplayName(provider)} credentials: ${String(err?.message ?? 'authentication failed').slice(0, 160)}`);
  }
  const account = verified.emails[0] ?? verified.displayName ?? verified.accountId ?? null;
  const saved = await saveEnterpriseConnectorToken(userId, provider, token, {
    baseUrl: verified.baseUrl ?? baseUrl,
    account,
  });
  await purgePrincipalCache(userId);
  logger.info(`work-sync: saved verified ${provider} credential for userId=${userId} (${verified.scopes?.length ?? 0} scope(s))`);
  return { ...saved, scopesCount: verified.scopes?.length ?? 0 };
}

export async function testEnterpriseCredential(
  userId: string,
  input: { provider: EnterpriseTokenProvider; token?: string; baseUrl?: string | null },
): Promise<{ ok: boolean; account: string | null; scopesCount: number; error?: string }> {
  const { provider } = input;
  const meta = await loadEnterpriseConnectorMeta(userId, provider);
  const token = input.token?.trim() || (await loadEnterpriseConnectorToken(userId, provider));
  const baseUrl = input.baseUrl?.trim() || meta.baseUrl;
  if (!token) return { ok: false, account: null, scopesCount: 0, error: `No ${providerDisplayName(provider)} API token saved.` };
  if ((provider === 'jira' || provider === 'confluence') && !baseUrl) {
    return { ok: false, account: null, scopesCount: 0, error: `${providerDisplayName(provider)} requires a site URL.` };
  }
  try {
    const verified = await verifyEnterpriseIdentity(provider, token, baseUrl);
    return {
      ok: true,
      account: verified.emails[0] ?? verified.displayName ?? verified.accountId ?? null,
      scopesCount: verified.scopes?.length ?? 0,
    };
  } catch (err: any) {
    return { ok: false, account: null, scopesCount: 0, error: String(err?.message ?? 'Connection failed').slice(0, 160) };
  }
}

export async function removeEnterpriseCredential(
  userId: string,
  provider: EnterpriseTokenProvider,
): Promise<void> {
  await deleteEnterpriseConnectorToken(userId, provider);
  await purgeForDisconnect(userId, provider);
}

async function ownPersonal(userId: string, sourceId: string) {
  const s = await prisma.workSyncSource.findFirst({ where: { id: sourceId, ownerUserId: userId, kind: 'personal' } });
  if (!s) throw new WorkSyncError(404, 'NOT_FOUND', 'Sync source not found.');
  return s;
}

export async function setPersonalPaused(userId: string, sourceId: string, paused: boolean): Promise<SourceView> {
  const s = await ownPersonal(userId, sourceId);
  if (!paused) refuseAirgap();
  const row = await prisma.workSyncSource.update({ where: { id: s.id }, data: paused ? { status: 'paused' } : { status: 'active', backoffUntil: null, consecutiveFailures: 0 } });
  if (!paused) void runSourceLocked(row.id).catch(() => {});
  return toView(row);
}

/** Turn sync off: the source, its synced items, ACLs and chunks are deleted (the purge). */
export async function disablePersonal(userId: string, sourceId: string): Promise<void> {
  const s = await ownPersonal(userId, sourceId);
  await purgeSource(s.id);
}

export async function resyncPersonal(userId: string, sourceId: string): Promise<SourceView> {
  refuseAirgap();
  const s = await ownPersonal(userId, sourceId);
  await requestRecrawl(s.id);
  void runSourceLocked(s.id, { force: true }).catch(() => {});
  return toView(await prisma.workSyncSource.findUniqueOrThrow({ where: { id: s.id } }));
}

// ── Org sources (admin) ──────────────────────────────────────────────────────

export interface OrgSourceInput {
  provider: WorkSyncProvider;
  name?: string;
  target: {
    driveId?: string;
    siteId?: string;
    sharedDriveId?: string;
    webUrl?: string;
    baseUrl?: string;
    projectKey?: string;
    spaceKey?: string;
    spaceId?: string;
    workspaceId?: string;
    workspaceName?: string;
    orgId?: string;
    orgKey?: string;
  };
  googleLabel?: string | null;
  organizationId?: string | null;
  includePaths?: string[];
  excludePaths?: string[];
  permissionMode?: PermissionMode;
  maxFileBytes?: number;
  maxItems?: number;
}

function cleanTarget(
  provider: WorkSyncProvider,
  t: OrgSourceInput['target'],
  opts: { allowEmptyScopeForPersonal?: boolean } = {},
): Record<string, string> {
  const id = (v: unknown) => (typeof v === 'string' && /^[A-Za-z0-9!,._:-]{1,300}$/.test(v.trim()) ? v.trim() : null);
  const out: Record<string, string> = {};
  if (provider === 'microsoft') {
    const driveId = id(t.driveId); const siteId = id(t.siteId);
    if (!driveId && !siteId) throw new WorkSyncError(400, 'INVALID_TARGET', 'Pick a SharePoint site or document library.');
    if (driveId) out.driveId = driveId;
    if (siteId) out.siteId = siteId;
  } else if (provider === 'google') {
    const shared = id(t.sharedDriveId);
    if (!shared) throw new WorkSyncError(400, 'INVALID_TARGET', 'Pick a shared drive.');
    out.sharedDriveId = shared;
  } else if (provider === 'jira') {
    let baseUrl: string;
    try { baseUrl = safeEnterpriseOrigin(t.baseUrl); } catch { throw new WorkSyncError(400, 'INVALID_TARGET', 'Jira requires a valid HTTPS site URL.'); }
    const pk = typeof t.projectKey === 'string' ? t.projectKey.trim().toUpperCase() : '';
    if (!/^[A-Z][A-Z0-9_]{0,31}$/.test(pk)) throw new WorkSyncError(400, 'INVALID_TARGET', 'Pick a valid Jira project key (e.g. ENG).');
    out.baseUrl = baseUrl;
    out.projectKey = pk;
  } else if (provider === 'confluence') {
    let baseUrl: string;
    try { baseUrl = safeEnterpriseOrigin(t.baseUrl); } catch { throw new WorkSyncError(400, 'INVALID_TARGET', 'Confluence requires a valid HTTPS site URL.'); }
    const sk = typeof t.spaceKey === 'string' ? t.spaceKey.trim() : '';
    if (!/^[A-Za-z0-9~_.-]{1,128}$/.test(sk)) throw new WorkSyncError(400, 'INVALID_TARGET', 'Pick a valid Confluence space key.');
    out.baseUrl = baseUrl;
    out.spaceKey = sk;
    const sid = id(t.spaceId);
    if (sid) out.spaceId = sid;
  } else if (provider === 'notion') {
    const wsId = id(t.workspaceId);
    if (wsId) out.workspaceId = wsId;
    else if (!opts.allowEmptyScopeForPersonal) {
      // Notion adapter resolves workspaceId from `/users/me` if omitted on connect
    }
    if (typeof t.workspaceName === 'string' && t.workspaceName.trim()) out.workspaceName = t.workspaceName.trim().slice(0, 120);
  } else if (provider === 'linear') {
    const orgId = id(t.orgId);
    if (orgId) out.orgId = orgId;
    if (typeof t.orgKey === 'string' && t.orgKey.trim()) out.orgKey = t.orgKey.trim().slice(0, 120);
  }
  if (typeof t.webUrl === 'string' && /^https:\/\/[^\s]{1,500}$/.test(t.webUrl)) out.webUrl = t.webUrl;
  return out;
}

const clampInt = (v: unknown, min: number, max: number, dflt: number) => {
  const n = Number(v);
  return Number.isFinite(n) ? Math.max(min, Math.min(max, Math.floor(n))) : dflt;
};

export async function adminOverview(adminId: string): Promise<{
  available: boolean; airgap: boolean; sources: SourceView[];
  orgs: Array<{ id: string; name: string }>;
  connections: {
    microsoft: { configured: boolean; connected: boolean; account: string | null; missingScopes: ScopeNeedView[]; enabledFeatures: string[] };
    google: { configured: boolean; accounts: Array<{ label: string; email: string | null; missingScopes: ScopeNeedView[]; directory: boolean }> };
    enterprise: Record<EnterpriseTokenProvider, EnterpriseConnectorMeta>;
  };
  requiredScopes: { microsoft: ScopeNeedView[]; google: ScopeNeedView[] };
}> {
  const airgap = !workSyncAvailable();
  const [rows, ms, gw, enterprise, orgs] = await Promise.all([
    prisma.workSyncSource.findMany({ where: { kind: 'org' }, orderBy: { createdAt: 'asc' } }),
    microsoftConnection(adminId),
    googleConnections(adminId),
    listEnterpriseConnectorMeta(adminId),
    prisma.organization.findMany({ where: { personal: false }, select: { id: true, name: true }, orderBy: { name: 'asc' }, take: 200 }).catch(() => []),
  ]);
  return {
    available: !airgap,
    airgap,
    sources: await Promise.all(rows.map(toView)),
    orgs,
    connections: {
      microsoft: { configured: ms.configured, connected: ms.connected, account: ms.email, missingScopes: ms.connected ? missingWorkSyncScopes('microsoft', 'org', ms.scopes).map(viewNeed) : [], enabledFeatures: ms.enabledFeatures },
      google: {
        configured: gw.configured,
        accounts: gw.accounts.map((a) => ({
          label: a.label, email: a.email,
          missingScopes: missingWorkSyncScopes('google', 'org', a.scopes).map(viewNeed),
          directory: googleDirectoryGranted(a.scopes),
        })),
      },
      enterprise,
    },
    requiredScopes: { microsoft: WORK_SYNC_SCOPE_NEEDS.microsoft.org.map(viewNeed), google: WORK_SYNC_SCOPE_NEEDS.google.org.map(viewNeed) },
  };
}

export async function createOrgSource(adminId: string, input: OrgSourceInput): Promise<{ source: SourceView; needsConsent: boolean; missingScopes: ScopeNeedView[] }> {
  refuseAirgap();
  let scopes: string[] = [];
  let googleLabel: string | null = null;
  let mergedTarget = input.target;
  if (input.provider === 'microsoft') {
    const ms = await microsoftConnection(adminId);
    if (!ms.configured) throw new WorkSyncError(409, 'NOT_CONFIGURED', 'Microsoft 365 is not set up on this instance.');
    if (!ms.connected) throw new WorkSyncError(409, 'NOT_CONNECTED', 'Connect your Microsoft 365 account first (Account → Integrations).');
    scopes = ms.scopes;
  } else if (input.provider === 'google') {
    const gw = await googleConnections(adminId);
    const account = input.googleLabel ? gw.accounts.find((a) => a.label === input.googleLabel) : gw.accounts[0];
    if (!account) throw new WorkSyncError(409, 'NOT_CONNECTED', 'Connect your Google account first (Account → Integrations).');
    scopes = account.scopes;
    googleLabel = account.label;
  } else {
    const [tok, meta] = await Promise.all([
      loadEnterpriseConnectorToken(adminId, input.provider),
      loadEnterpriseConnectorMeta(adminId, input.provider),
    ]);
    if (!tok) throw new WorkSyncError(409, 'NOT_CONNECTED', `Connect your ${providerDisplayName(input.provider)} API token first.`);
    if (meta.baseUrl && !input.target.baseUrl) {
      mergedTarget = { ...input.target, baseUrl: meta.baseUrl };
    }
  }
  const target = cleanTarget(input.provider, mergedTarget);
  if (input.organizationId) {
    const org = await prisma.organization.findFirst({ where: { id: input.organizationId, personal: false }, select: { id: true } });
    if (!org) throw new WorkSyncError(400, 'INVALID_ORG', 'That organization does not exist.');
  }
  const missing = missingWorkSyncScopes(input.provider, 'org', scopes);
  const defaultName = input.provider === 'microsoft'
    ? 'SharePoint library'
    : input.provider === 'google'
      ? 'Shared drive'
      : input.provider === 'jira' && target.projectKey
        ? `Jira · ${target.projectKey}`
        : input.provider === 'confluence' && target.spaceKey
          ? `Confluence · ${target.spaceKey}`
          : providerDisplayName(input.provider);
  const row = await prisma.workSyncSource.create({
    data: {
      kind: 'org', provider: input.provider, ownerUserId: adminId, googleLabel,
      organizationId: input.organizationId || null,
      name: String(input.name ?? '').trim().slice(0, 120) || defaultName,
      target,
      includePaths: cleanPathRules(input.includePaths), excludePaths: cleanPathRules(input.excludePaths),
      permissionMode: isPermissionMode(input.permissionMode) ? input.permissionMode : 'standard',
      maxFileBytes: clampInt(input.maxFileBytes, 1024, WORK_SYNC_LIMITS.maxFileBytesMax, WORK_SYNC_LIMITS.maxFileBytesDefault),
      maxItems: clampInt(input.maxItems, 1, WORK_SYNC_LIMITS.maxItemsMax, WORK_SYNC_LIMITS.maxItemsOrgDefault),
      status: missing.length ? 'needs_consent' : 'active',
    },
  });
  logger.info(`work-sync: org ${input.provider} source ${row.id} created by admin ${adminId}${missing.length ? ' (needs consent)' : ''}`);
  if (!missing.length) void runSourceLocked(row.id).catch(() => {});
  return { source: await toView(row), needsConsent: missing.length > 0, missingScopes: missing.map(viewNeed) };
}

export interface OrgSourcePatch {
  name?: string;
  includePaths?: string[];
  excludePaths?: string[];
  permissionMode?: PermissionMode;
  maxFileBytes?: number;
  maxItems?: number;
  paused?: boolean;
  organizationId?: string | null;
}

async function orgSource(id: string) {
  const s = await prisma.workSyncSource.findFirst({ where: { id, kind: 'org' } });
  if (!s) throw new WorkSyncError(404, 'NOT_FOUND', 'Work source not found.');
  return s;
}

export async function updateOrgSource(id: string, patch: OrgSourcePatch): Promise<SourceView> {
  const s = await orgSource(id);
  if (patch.paused === false) refuseAirgap();
  const data: Record<string, unknown> = {};
  if (typeof patch.name === 'string' && patch.name.trim()) data.name = patch.name.trim().slice(0, 120);
  const rulesChanged = patch.includePaths !== undefined || patch.excludePaths !== undefined;
  if (patch.includePaths !== undefined) data.includePaths = cleanPathRules(patch.includePaths);
  if (patch.excludePaths !== undefined) data.excludePaths = cleanPathRules(patch.excludePaths);
  const modeChanged = patch.permissionMode !== undefined && isPermissionMode(patch.permissionMode) && patch.permissionMode !== s.permissionMode;
  if (modeChanged) data.permissionMode = patch.permissionMode;
  if (patch.maxFileBytes !== undefined) data.maxFileBytes = clampInt(patch.maxFileBytes, 1024, WORK_SYNC_LIMITS.maxFileBytesMax, s.maxFileBytes);
  if (patch.maxItems !== undefined) data.maxItems = clampInt(patch.maxItems, 1, WORK_SYNC_LIMITS.maxItemsMax, s.maxItems);
  if (patch.organizationId !== undefined) {
    if (patch.organizationId) {
      const org = await prisma.organization.findFirst({ where: { id: patch.organizationId, personal: false }, select: { id: true } });
      if (!org) throw new WorkSyncError(400, 'INVALID_ORG', 'That organization does not exist.');
    }
    data.organizationId = patch.organizationId || null;
  }
  if (patch.paused === true) data.status = 'paused';
  if (patch.paused === false) Object.assign(data, { status: 'active', backoffUntil: null, consecutiveFailures: 0 });
  await prisma.workSyncSource.update({ where: { id: s.id }, data });
  if (rulesChanged) await reapplyPathRules(s.id);
  // A raised cap re-queues the files the old cap skipped (the engine re-applies the new one).
  const capsRaised = (typeof data.maxItems === 'number' && data.maxItems > s.maxItems) || (typeof data.maxFileBytes === 'number' && data.maxFileBytes > s.maxFileBytes);
  if (capsRaised) {
    await prisma.workSyncItem.updateMany({ where: { sourceId: s.id, isFolder: false, status: 'skipped', skipReason: { in: ['count_cap', 'too_large'] } }, data: { status: 'pending', skipReason: null, needsContent: true } });
  }
  if (modeChanged) {
    // A new permission mode changes what every snapshot means: hide every item until its ACL is re-read under the new mode.
    await prisma.workSyncItem.updateMany({ where: { sourceId: s.id, isFolder: false }, data: { aclStale: true, needsAcl: true } });
  }
  if (patch.paused === false || modeChanged) void runSourceLocked(s.id).catch(() => {});
  return toView(await prisma.workSyncSource.findUniqueOrThrow({ where: { id: s.id } }));
}

export async function recrawlOrgSource(id: string): Promise<SourceView> {
  refuseAirgap();
  const s = await orgSource(id);
  await requestRecrawl(s.id);
  void runSourceLocked(s.id, { force: true }).catch(() => {});
  return toView(await prisma.workSyncSource.findUniqueOrThrow({ where: { id: s.id } }));
}

export async function deleteOrgSource(id: string): Promise<void> {
  const s = await orgSource(id);
  await purgeSource(s.id);
}

/**
 * What the admin can pick: SharePoint sites (search) and a site's document
 * libraries, or the Google shared drives the admin's account can see. Ids and
 * display names only, from the ADMIN's own delegated token.
 */
export async function listTargets(
  adminId: string,
  q: { provider: WorkSyncProvider; search?: string; siteId?: string; googleLabel?: string | null },
): Promise<Array<{
  kind: 'site' | 'library' | 'shared_drive' | 'jira_project' | 'confluence_space' | 'notion_workspace' | 'linear_org';
  id: string;
  name: string;
  webUrl: string | null;
  siteId?: string;
  target?: Record<string, string>;
}>> {
  refuseAirgap();
  const search = String(q.search ?? '').trim().slice(0, 100);
  if (isEnterpriseTokenProvider(q.provider)) {
    const [tok, meta] = await Promise.all([
      loadEnterpriseConnectorToken(adminId, q.provider),
      loadEnterpriseConnectorMeta(adminId, q.provider),
    ]);
    if (!tok) throw new WorkSyncError(409, 'NOT_CONNECTED', `Save your ${providerDisplayName(q.provider)} API token first.`);
    try {
      return await listEnterpriseTargets(q.provider, tok, { baseUrl: meta.baseUrl, search });
    } catch (err: any) {
      throw new WorkSyncError(502, 'PROVIDER_ERROR', `${providerDisplayName(q.provider)} did not answer: ${String(err?.message ?? 'try again').slice(0, 120)}`);
    }
  }
  if (q.provider === 'microsoft') {
    const { getValidMicrosoftToken } = await import('../microsoft/token-manager');
    const { graphRequest } = await import('../microsoft/graph-client');
    const t = await getValidMicrosoftToken(adminId);
    if (!t.ok) throw new WorkSyncError(409, 'NOT_CONNECTED', 'Connect your Microsoft 365 account first (Account → Integrations).');
    try {
      if (q.siteId) {
        const r: any = await graphRequest(t.token, `/sites/${encodeURIComponent(q.siteId)}/drives`, { operation: 'library list', query: { $select: 'id,name,webUrl,driveType' } });
        return (r?.value ?? []).filter((d: any) => d?.id).map((d: any) => ({ kind: 'library' as const, id: String(d.id), name: String(d.name ?? ''), webUrl: typeof d.webUrl === 'string' ? d.webUrl : null, siteId: q.siteId }));
      }
      const r: any = await graphRequest(t.token, '/sites', { operation: 'site search', query: { search: search || '*', $select: 'id,displayName,name,webUrl' } });
      return (r?.value ?? []).filter((x: any) => x?.id).slice(0, 50).map((x: any) => ({ kind: 'site' as const, id: String(x.id), name: String(x.displayName || x.name || ''), webUrl: typeof x.webUrl === 'string' ? x.webUrl : null }));
    } catch (err: any) {
      const status = Number(err?.status) || 502;
      throw new WorkSyncError(status === 403 ? 409 : 502, status === 403 ? 'NEEDS_CONSENT' : 'PROVIDER_ERROR', status === 403 ? 'Microsoft refused: grant the work-sync permissions first.' : 'Microsoft 365 did not answer — try again.');
    }
  }
  const row = await (prisma as any).googleOAuthToken.findFirst({ where: { userId: adminId, ...(q.googleLabel ? { label: q.googleLabel } : {}) }, orderBy: { createdAt: 'asc' }, select: { label: true } });
  if (!row) throw new WorkSyncError(409, 'NOT_CONNECTED', 'Connect your Google account first (Account → Integrations).');
  const { getValidToken } = await import('../google/token-manager');
  const token = await getValidToken(adminId, row.label);
  if (!token) throw new WorkSyncError(409, 'NOT_CONNECTED', 'Your Google connection needs to be reconnected.');
  const { googleRequest, DRIVE_API } = await import('./google-http');
  try {
    const r: any = await googleRequest(token, `${DRIVE_API}/drives`, { query: { pageSize: 50, fields: 'drives(id,name)', ...(search ? { q: `name contains '${search.replace(/['\\]/g, '')}'` } : {}) } });
    return (r?.drives ?? []).filter((d: any) => d?.id).map((d: any) => ({ kind: 'shared_drive' as const, id: String(d.id), name: String(d.name ?? ''), webUrl: `https://drive.google.com/drive/folders/${encodeURIComponent(String(d.id))}` }));
  } catch {
    throw new WorkSyncError(502, 'PROVIDER_ERROR', 'Google Drive did not answer — try again.');
  }
}

// ── Purge paths ──────────────────────────────────────────────────────────────

/** Delete a source and everything synced from it (items, ACL rows and chunks cascade). */
export async function purgeSource(sourceId: string): Promise<void> {
  const r = await prisma.workSyncSource.deleteMany({ where: { id: sourceId } });
  logger.info(`work-sync: source ${sourceId} purged (${r.count})`);
}

/** A provider connection was disconnected: the user's personal sources for it are purged; org sources they connected stop (needs reconnect). */
export async function purgeForDisconnect(userId: string, provider: WorkSyncProvider, googleLabel?: string | null): Promise<void> {
  try {
    const personal = await prisma.workSyncSource.findMany({
      where: { ownerUserId: userId, kind: 'personal', provider, ...(provider === 'google' && googleLabel ? { googleLabel } : {}) },
      select: { id: true },
    });
    for (const s of personal) await purgeSource(s.id);
    await prisma.workSyncSource.updateMany({
      where: { ownerUserId: userId, kind: 'org', provider, ...(provider === 'google' && googleLabel ? { googleLabel } : {}) },
      data: { status: 'error', lastError: 'not_connected', lastErrorAt: new Date() },
    });
    await purgePrincipalCache(userId);
  } catch (err: any) {
    logger.warn(`work-sync: disconnect purge failed for userId=${userId}: ${String(err?.message ?? err).slice(0, 80)}`);
  }
}

/** Principals are only ever resolved (and cached) while an org source exists — no org source, nothing to drop. */
async function anyOrgSource(): Promise<boolean> {
  try {
    return (await prisma.workSyncSource.count({ where: { kind: 'org' } })) > 0;
  } catch {
    return false;
  }
}

/** A user was removed from an org: their cached principals go; org sources they connected for that org are paused. */
export async function purgeForOrgRemoval(userId: string, organizationId: string): Promise<void> {
  try {
    if (!(await anyOrgSource())) return;
    await purgePrincipalCache(userId);
    await prisma.workSyncSource.updateMany({ where: { ownerUserId: userId, kind: 'org', organizationId }, data: { status: 'paused', lastError: 'not_connected', lastErrorAt: new Date() } });
  } catch (err: any) {
    logger.warn(`work-sync: org-removal purge failed for userId=${userId}: ${String(err?.message ?? err).slice(0, 80)}`);
  }
}

/** Account deletion: the rows cascade with the user (FK); this drops what lives outside the database. */
export async function purgeForAccountDeletion(userId: string): Promise<void> {
  if (!(await anyOrgSource())) return;
  await purgePrincipalCache(userId);
}

// ── Running ──────────────────────────────────────────────────────────────────

const inProcess = new Set<string>();

/** Run a source under a per-source lock (Redis NX across processes, a Set within one). */
export async function runSourceLocked(sourceId: string, opts: { force?: boolean } = {}): Promise<RunSummary | null> {
  if (inProcess.has(sourceId)) return null;
  inProcess.add(sourceId);
  let redis: any = null;
  const key = `worksync:lock:${sourceId}`;
  try {
    try {
      redis = (await import('../../../config/redis')).default;
      const got = await redis.set(key, '1', { NX: true, EX: Math.ceil(WORK_SYNC_LIMITS.runBudgetMs / 1000) + 60 });
      if (got === null) return null;
    } catch { redis = null; /* no Redis: the in-process lock stands (the cron's lease keeps workers apart) */ }
    return await runSource(sourceId, opts);
  } finally {
    inProcess.delete(sourceId);
    if (redis) await redis.del(key).catch(() => {});
  }
}

/** The worker cron (every 300 s): run the due sources, bounded. Never throws; returns the ≤200-char pass summary. */
export async function runWorkSyncCronOnce(now: number = Date.now()): Promise<string> {
  try {
    if (!workSyncAvailable()) return 'work sync: off (air-gap)';
    const started = Date.now();
    const due = await prisma.workSyncSource.findMany({
      where: {
        status: { not: 'paused' },
        OR: [{ backoffUntil: null }, { backoffUntil: { lte: new Date(now) } }],
        AND: [{ OR: [{ phase: 'crawl' }, { lastSyncAt: null }, { lastSyncAt: { lte: new Date(now - WORK_SYNC_LIMITS.syncIntervalMs) } }] }],
      },
      orderBy: [{ lastSyncAt: { sort: 'asc', nulls: 'first' } }],
      take: WORK_SYNC_LIMITS.sourcesPerPass,
      select: { id: true },
    });
    let ran = 0; let failed = 0; let indexed = 0; let removed = 0;
    for (const s of due) {
      if (Date.now() - started > WORK_SYNC_LIMITS.passBudgetMs) break;
      const r = await runSourceLocked(s.id);
      if (!r) continue;
      ran += 1;
      if (r.outcome === 'error') failed += 1;
      indexed += r.indexed;
      removed += r.removed;
    }
    return `work sync: ${ran}/${due.length} source(s) ran, ${failed} failed, ${indexed} indexed, ${removed} removed`;
  } catch (err: any) {
    logger.warn(`work-sync cron failed: ${String(err?.message ?? err).slice(0, 120)}`);
    return 'work sync: pass failed';
  }
}

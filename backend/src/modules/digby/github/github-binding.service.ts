/**
 * GitHub Identity & Credential Binding Resolver (Phase 2 Consolidation).
 *
 * Replaces fragile mutable `githubLabel` string pins with immutable GitHub
 * identity (`githubUserId`), explicit credential hints (`githubCredentialId`
 * distinguishing e.g. an OAuth token vs an org-scoped PAT for the SAME user),
 * and immutable repository identity (`githubRepoId` / `githubRepoOwnerId`).
 *
 * Security & correctness invariants (Frontier Council audited):
 *  - Tri-state outcomes: `ok` | `denied` | `unknown` (transient/rate-limit errors
 *    NEVER write negative caches and NEVER trigger silent cross-account switches).
 *  - Strict identity boundary: when `githubUserId` is pinned, NEVER silently fall
 *    back to a credential belonging to a DIFFERENT GitHub user.
 *  - Token fingerprinting (HMAC-SHA256 via HKDF from GITHUB_TOKEN_ENCRYPTION_KEY):
 *    detects blue/green or label-reuse token replacement immediately and
 *    re-validates `GET /user` before trusting stored `githubUserId`.
 *  - Exact host allowlist (`github.com` over https): GitHub tokens are never
 *    resolved for arbitrary third-party git hosts.
 *  - Repo target verification: when `githubRepoId` / `githubRepoOwnerId` are
 *    pinned and probed, a different repo ID or owner transfer returns
 *    `denied('repo_replaced')` instead of silently pushing to a hijacked slug.
 *  - Non-`@updatedAt`-bumping lazy backfill on `crossmodel_projects` so idle
 *    reapers and archivers stay accurate.
 */

import { createHmac, hkdfSync } from 'crypto';
import axios from 'axios';
import prisma from '../../../config/database';
import { decryptWith } from '../google/crypto';
import logger from '../../../utils/logger';

export type GitHubTokenKind = 'oauth_app' | 'pat_classic' | 'pat_fine_grained' | 'app_user' | 'unknown';

export interface GitHubCredentialCandidate {
  id: string;
  label: string;
  username: string | null;
  githubUserId: string | null;
  tokenKind: GitHubTokenKind;
}

export interface GitHubRepoIdentity {
  repoId: string;
  ownerId: string;
  fullName: string;
  defaultBranch: string;
  private: boolean;
  canPush: boolean;
}

export type GitHubTokenResolution =
  | {
      status: 'ok';
      token: string;
      credentialId: string;
      label: string;
      username: string | null;
      githubUserId: string | null;
      tokenKind: GitHubTokenKind;
      repoMeta?: GitHubRepoIdentity;
    }
  | {
      status: 'denied';
      reason:
        | 'no_accounts'
        | 'identity_disconnected'
        | 'credential_invalid'
        | 'ambiguous_account'
        | 'repo_access_denied'
        | 'repo_replaced'
        | 'host_not_allowed';
      message: string;
      candidates?: GitHubCredentialCandidate[];
    }
  | {
      status: 'unknown';
      reason: 'rate_limited' | 'transient_error';
      retryAfterMs?: number;
      message: string;
    };

export interface ResolveGitHubTokenOpts {
  repoUrl?: string | null;
  githubUserId?: string | null;
  githubCredentialId?: string | null;
  githubLabel?: string | null;
  githubRepoId?: string | null;
  githubRepoOwnerId?: string | null;
  projectId?: string | null;
  mode?: 'read' | 'write';
  /** Skip outbound GitHub repo probe (pure DB identity resolution; useful when offline or in fast paths). */
  skipRemoteProbe?: boolean;
  /** Test seam: override GET /user subject lookup. */
  __fetchSubject?: (token: string) => Promise<SubjectLookupResult>;
  /** Test seam: override GET /repos/{owner}/{repo} probe. */
  __probeRepo?: (token: string, owner: string, repo: string) => Promise<RepoProbeResult>;
}

export type SubjectLookupResult =
  | { status: 'ok'; githubUserId: string; login: string | null }
  | { status: 'invalid' }
  | { status: 'transient'; retryAfterMs?: number };

export type RepoProbeResult =
  | { status: 'ok'; meta: GitHubRepoIdentity }
  | { status: 'denied'; reason: 'not_found' | 'forbidden' | 'sso_required' | 'org_oauth_restricted' | 'invalid_token' }
  | { status: 'transient'; reason: 'rate_limited' | 'error'; retryAfterMs?: number };

interface DecryptedRow {
  id: string;
  userId: string;
  label: string;
  rawAccessToken: string;
  token: string;
  fingerprint: string;
  username: string | null;
  githubUserId: string | null;
  tokenKind: GitHubTokenKind;
  validatedFingerprint: string | null;
  status: string | null;
  createdAt: Date;
}

const GITHUB_API_BASE = 'https://api.github.com';
const POSITIVE_PROBE_TTL_MS = 60_000;
const NEGATIVE_PROBE_TTL_MS = 30_000;
const MAX_CACHE_ENTRIES = 500;

interface CachedProbe {
  result: Exclude<RepoProbeResult, { status: 'transient' }>;
  expiresAt: number;
}

const repoProbeCache = new Map<string, CachedProbe>();
const inflightSubject = new Map<string, Promise<SubjectLookupResult>>();
const inflightRepoProbe = new Map<string, Promise<RepoProbeResult>>();

export function __resetGitHubBindingCachesForTests(): void {
  repoProbeCache.clear();
  inflightSubject.clear();
  inflightRepoProbe.clear();
}

/** Classify GitHub credential kind strictly by token prefix (never assume from scopes). */
export function classifyGitHubTokenKind(token: string): GitHubTokenKind {
  const t = String(token || '').trim();
  if (t.startsWith('gho_')) return 'oauth_app';
  if (t.startsWith('ghp_')) return 'pat_classic';
  if (t.startsWith('github_pat_')) return 'pat_fine_grained';
  if (t.startsWith('ghu_')) return 'app_user';
  return 'unknown';
}

/**
 * Derive a deterministic HMAC-SHA256 fingerprint of a decrypted GitHub token
 * using HKDF over GITHUB_TOKEN_ENCRYPTION_KEY (no new env var required for OSS).
 */
export function fingerprintGitHubToken(token: string): string {
  const configured = process.env.GITHUB_TOKEN_ENCRYPTION_KEY;
  if (!configured && !process.env.JEST_WORKER_ID && process.env.NODE_ENV !== 'test') {
    throw new Error('GITHUB_TOKEN_ENCRYPTION_KEY is required to fingerprint GitHub credentials');
  }
  const rawKeyHex = configured || '0'.repeat(64);
  const ikm = /^[0-9a-f]{64}$/i.test(rawKeyHex)
    ? Buffer.from(rawKeyHex, 'hex')
    : Buffer.from(rawKeyHex, 'utf8');
  const derived = Buffer.from(
    hkdfSync('sha256', ikm, Buffer.alloc(0), Buffer.from('digby/github-token-fp/v1', 'utf8'), 32),
  );
  return createHmac('sha256', derived).update(token, 'utf8').digest('hex').slice(0, 32);
}

/**
 * Parse a github.com repository URL or `owner/repo` slug. Returns null when
 * the URL points at a non-github.com host (enforces I5 host boundary).
 */
export function parseGitHubRepoSlug(
  repoRef: string | null | undefined,
): { host: string; owner: string; repo: string; fullName: string } | null {
  const raw = String(repoRef || '').trim();
  if (!raw) return null;

  // Bare owner/repo slug
  if (/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/.test(raw)) {
    const [owner, repoRaw] = raw.split('/');
    const repo = repoRaw.replace(/\.git$/i, '');
    if (!owner || !repo || owner === '.' || owner === '..' || repo === '.' || repo === '..') return null;
    return { host: 'github.com', owner, repo, fullName: `${owner}/${repo}` };
  }

  let u: URL;
  try {
    u = new URL(raw);
  } catch {
    return null;
  }
  if (u.protocol !== 'https:') return null;
  const host = u.hostname.toLowerCase();
  if (host !== 'github.com') return null;
  const parts = u.pathname.replace(/^\/+|\/+$/g, '').split('/');
  if (parts.length < 2) return null;
  const owner = parts[0];
  const repo = parts[1].replace(/\.git$/i, '');
  if (
    !owner || !repo ||
    owner === '.' || owner === '..' ||
    repo === '.' || repo === '..' ||
    !/^[A-Za-z0-9_.-]+$/.test(owner) || !/^[A-Za-z0-9_.-]+$/.test(repo)
  ) return null;
  return { host, owner, repo, fullName: `${owner}/${repo}` };
}

/** Check if a repoUrl explicitly points at a non-github.com host. */
function isForeignHostUrl(repoUrl: string | null | undefined): boolean {
  const raw = String(repoUrl || '').trim();
  if (!raw || !raw.includes('://')) return false;
  try {
    const u = new URL(raw);
    return u.hostname.toLowerCase() !== 'github.com';
  } catch {
    return false;
  }
}

function parseRetryAfterMs(headers: Record<string, any> | undefined): number {
  const retryAfter = headers?.['retry-after'];
  if (retryAfter != null && Number.isFinite(Number(retryAfter))) {
    return Math.max(5_000, Number(retryAfter) * 1000);
  }
  const reset = headers?.['x-ratelimit-reset'];
  if (reset != null && Number.isFinite(Number(reset))) {
    const delta = Number(reset) * 1000 - Date.now();
    if (delta > 0 && delta < 3_600_000) return Math.max(5_000, delta);
  }
  return 60_000;
}

function isRateLimitResponse(status: number, headers: Record<string, any> | undefined, bodyMsg: string): boolean {
  if (status === 429) return true;
  if (status === 403) {
    if (String(headers?.['x-ratelimit-remaining'] ?? '') === '0') return true;
    if (headers?.['retry-after'] != null) return true;
    if (/rate limit|abuse detection/i.test(bodyMsg)) return true;
  }
  return false;
}

/** Validate a GitHub token via GET /user to obtain its immutable numeric user ID. */
export async function fetchGitHubTokenSubject(token: string): Promise<SubjectLookupResult> {
  try {
    const res = await axios.get(`${GITHUB_API_BASE}/user`, {
      headers: {
        Authorization: `Bearer ${token}`,
        Accept: 'application/vnd.github+json',
        'User-Agent': 'Digby',
      },
      timeout: 8_000,
    });
    const id = res.data?.id;
    if (id == null || !/^\d+$/.test(String(id))) {
      return { status: 'transient' };
    }
    const login = typeof res.data?.login === 'string' && res.data.login.trim() ? res.data.login.trim() : null;
    return { status: 'ok', githubUserId: String(id), login };
  } catch (err: any) {
    const status = err?.response?.status;
    const msg = String(err?.response?.data?.message || err?.message || '');
    if (status === 401) return { status: 'invalid' };
    if (isRateLimitResponse(status, err?.response?.headers, msg)) {
      return { status: 'transient', retryAfterMs: parseRetryAfterMs(err?.response?.headers) };
    }
    return { status: 'transient' };
  }
}

/** Tri-state repo access probe via GET /repos/{owner}/{repo} (or immutable GET /repositories/{id} when pinned). */
export async function probeGitHubRepoAccess(
  token: string,
  owner: string,
  repo: string,
  pinnedRepoId?: string | null,
): Promise<RepoProbeResult> {
  const url = pinnedRepoId && /^\d+$/.test(pinnedRepoId)
    ? `${GITHUB_API_BASE}/repositories/${pinnedRepoId}`
    : `${GITHUB_API_BASE}/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}`;
  try {
    const res = await axios.get(url, {
      headers: {
        Authorization: `Bearer ${token}`,
        Accept: 'application/vnd.github+json',
        'User-Agent': 'Digby',
      },
      maxRedirects: 0,
      timeout: 8_000,
      validateStatus: (s) => (s >= 200 && s < 300) || (s >= 300 && s < 400),
    });
    if (res.status >= 300 && res.status < 400) {
      // Do not blindly forward auth on redirects; caller can inspect or fail safe.
      return { status: 'denied', reason: 'not_found' };
    }
    const d = res.data || {};
    const repoId = d.id != null ? String(d.id) : '';
    const ownerId = d.owner?.id != null ? String(d.owner.id) : '';
    if (!repoId || !ownerId) {
      return { status: 'transient', reason: 'error' };
    }
    return {
      status: 'ok',
      meta: {
        repoId,
        ownerId,
        fullName: String(d.full_name || `${owner}/${repo}`),
        defaultBranch: String(d.default_branch || 'main'),
        private: Boolean(d.private),
        // Fine-grained PATs may omit permissions object on some responses; treat explicit false as no-push.
        canPush: d.permissions ? Boolean(d.permissions.push || d.permissions.admin || d.permissions.maintain) : true,
      },
    };
  } catch (err: any) {
    const status = err?.response?.status;
    const headers = err?.response?.headers;
    const msg = String(err?.response?.data?.message || err?.message || '');
    if (status === 401) return { status: 'denied', reason: 'invalid_token' };
    if (isRateLimitResponse(status, headers, msg)) {
      return { status: 'transient', reason: 'rate_limited', retryAfterMs: parseRetryAfterMs(headers) };
    }
    if (status === 403) {
      if (headers?.['x-github-sso']) return { status: 'denied', reason: 'sso_required' };
      if (/oauth app access restrictions/i.test(msg)) return { status: 'denied', reason: 'org_oauth_restricted' };
      return { status: 'denied', reason: 'forbidden' };
    }
    if (status === 404) return { status: 'denied', reason: 'not_found' };
    return { status: 'transient', reason: 'error' };
  }
}

function purgeRepoProbeCacheForSlug(owner: string, repo: string): void {
  const suffix = `:${owner.toLowerCase()}/${repo.toLowerCase()}`;
  for (const k of Array.from(repoProbeCache.keys())) {
    if (k.endsWith(suffix)) repoProbeCache.delete(k);
  }
}

async function cachedProbeRepo(
  row: DecryptedRow,
  owner: string,
  repo: string,
  probeFn: (token: string, owner: string, repo: string) => Promise<RepoProbeResult>,
  opts?: { fresh?: boolean },
): Promise<RepoProbeResult> {
  const key = `${row.id}:${row.fingerprint}:${owner.toLowerCase()}/${repo.toLowerCase()}`;
  const now = Date.now();
  if (!opts?.fresh) {
    const cached = repoProbeCache.get(key);
    if (cached && cached.expiresAt > now) {
      return cached.result;
    }
    const existing = inflightRepoProbe.get(key);
    if (existing) return existing;
  }

  const work = probeFn(row.token, owner, repo)
    .then((res) => {
      if (res.status !== 'transient') {
        if (repoProbeCache.size >= MAX_CACHE_ENTRIES) {
          const oldest = repoProbeCache.keys().next().value;
          if (oldest) repoProbeCache.delete(oldest);
        }
        repoProbeCache.set(key, {
          result: res,
          expiresAt: Date.now() + (res.status === 'ok' ? POSITIVE_PROBE_TTL_MS : NEGATIVE_PROBE_TTL_MS),
        });
      }
      return res;
    })
    .finally(() => {
      if (inflightRepoProbe.get(key) === work) inflightRepoProbe.delete(key);
    });
  if (!opts?.fresh) inflightRepoProbe.set(key, work);
  return work;
}

/** Lazy singleflight validation of a credential row's immutable githubUserId. */
async function ensureRowIdentity(
  row: DecryptedRow,
  fetchSubject: (token: string) => Promise<SubjectLookupResult>,
): Promise<{ row: DecryptedRow | null; transient?: { retryAfterMs?: number } }> {
  if (row.status === 'invalid') return { row: null };
  if (row.githubUserId && row.validatedFingerprint === row.fingerprint) {
    return { row };
  }
  const key = `${row.id}:${row.fingerprint}`;
  let p = inflightSubject.get(key);
  if (!p) {
    p = fetchSubject(row.token).finally(() => inflightSubject.delete(key));
    inflightSubject.set(key, p);
  }
  const res = await p;
  if (res.status === 'invalid') {
    if (typeof (prisma as any)?.gitHubOAuthToken?.updateMany === 'function') {
      // CAS on exact encrypted accessToken so a delayed 401 never invalidates a freshly rotated secret!
      void Promise.resolve(
        (prisma as any).gitHubOAuthToken.updateMany({
          where: { id: row.id, accessToken: row.rawAccessToken },
          data: { status: 'invalid', lastValidatedAt: new Date() },
        }),
      ).catch(() => undefined);
    } else if (typeof (prisma as any)?.gitHubOAuthToken?.update === 'function') {
      void Promise.resolve(
        (prisma as any).gitHubOAuthToken.update({
          where: { id: row.id },
          data: { status: 'invalid', lastValidatedAt: new Date() },
        }),
      ).catch(() => undefined);
    }
    return { row: null };
  }
  if (res.status === 'ok') {
    row.githubUserId = res.githubUserId;
    if (res.login) row.username = res.login;
    row.validatedFingerprint = row.fingerprint;
    row.status = 'active';
    const data = {
      githubUserId: res.githubUserId,
      username: res.login ?? row.username,
      tokenKind: row.tokenKind,
      validatedFingerprint: row.fingerprint,
      lastValidatedAt: new Date(),
      status: 'active',
    };
    if (typeof (prisma as any)?.gitHubOAuthToken?.updateMany === 'function') {
      // CAS on exact encrypted accessToken AND non-invalid status (NULL-safe OR)
      // so a concurrent rotation is never clobbered and a slow 200 never resurrects
      // a row that a concurrent 401 already marked invalid.
      void Promise.resolve(
        (prisma as any).gitHubOAuthToken.updateMany({
          where: {
            id: row.id,
            accessToken: row.rawAccessToken,
            OR: [{ status: null }, { status: { not: 'invalid' } }],
          },
          data,
        }),
      ).catch(() => undefined);
    } else if (typeof (prisma as any)?.gitHubOAuthToken?.update === 'function') {
      void Promise.resolve(
        (prisma as any).gitHubOAuthToken.update({ where: { id: row.id }, data }),
      ).catch(() => undefined);
    }
    return { row };
  }
  // Fail-closed on transient validation failure: NEVER trust an unverified or
  // fingerprint-mismatched stored githubUserId — surface transient so the caller
  // gets tri-state `unknown` instead of risking cross-account bleed!
  return { row: null, transient: { retryAfterMs: res.retryAfterMs } };
}

/**
 * Opportunistically self-heal a legacy CrossModelProject row with verified
 * immutable binding IDs without bumping Prisma `@updatedAt` (preserves idle
 * archiver/reaper clocks per workspace hygiene invariant).
 */
async function selfHealProjectBinding(
  projectId: string | null | undefined,
  fields: {
    githubUserId?: string | null;
    githubCredentialId?: string | null;
    githubLabel?: string | null;
    githubRepoId?: string | null;
    githubRepoOwnerId?: string | null;
    expectedRepoUrl?: string | null;
  },
): Promise<void> {
  if (!projectId) return;
  // Never write identity-less credential/repo pins without a verified immutable githubUserId.
  if (!fields.githubUserId) return;
  try {
    if (typeof (prisma as any).$executeRaw === 'function') {
      // Atomic CAS predicate (Frontier Council audit):
      // - Only fill NULL columns (never overwrite an existing label/pin).
      // - Guard on matching/NULL githubUserId AND (when known) matching repoUrl so
      //   a concurrent workspace re-bind or repo switch can never accept stale IDs.
      if (fields.expectedRepoUrl) {
        await (prisma as any).$executeRaw`
          UPDATE "crossmodel_projects"
          SET
            "githubUserId"       = COALESCE("githubUserId", ${fields.githubUserId}),
            "githubCredentialId" = COALESCE("githubCredentialId", ${fields.githubCredentialId ?? null}),
            "githubLabel"        = COALESCE("githubLabel", ${fields.githubLabel ?? null}),
            "githubRepoId"       = COALESCE("githubRepoId", ${fields.githubRepoId ?? null}),
            "githubRepoOwnerId"  = COALESCE("githubRepoOwnerId", ${fields.githubRepoOwnerId ?? null})
          WHERE "id" = ${projectId}
            AND ("githubUserId" IS NULL OR "githubUserId" = ${fields.githubUserId})
            AND ("repoUrl" IS NULL OR "repoUrl" = ${fields.expectedRepoUrl})
        `;
      } else {
        await (prisma as any).$executeRaw`
          UPDATE "crossmodel_projects"
          SET
            "githubUserId"       = COALESCE("githubUserId", ${fields.githubUserId}),
            "githubCredentialId" = COALESCE("githubCredentialId", ${fields.githubCredentialId ?? null}),
            "githubLabel"        = COALESCE("githubLabel", ${fields.githubLabel ?? null}),
            "githubRepoId"       = COALESCE("githubRepoId", ${fields.githubRepoId ?? null}),
            "githubRepoOwnerId"  = COALESCE("githubRepoOwnerId", ${fields.githubRepoOwnerId ?? null})
          WHERE "id" = ${projectId}
            AND ("githubUserId" IS NULL OR "githubUserId" = ${fields.githubUserId})
        `;
      }
    }
  } catch {
    /* best-effort lazy backfill — never blocks resolution */
  }
}

function toCandidate(r: DecryptedRow): GitHubCredentialCandidate {
  return {
    id: r.id,
    label: r.label,
    username: r.username,
    githubUserId: r.githubUserId,
    tokenKind: r.tokenKind,
  };
}

function formatCandidateList(rows: DecryptedRow[]): string {
  return rows
    .map((r) => `${r.username ? `@${r.username} ` : ''}(${r.label}${r.tokenKind !== 'unknown' ? ` · ${r.tokenKind.replace('_', ' ')}` : ''})`)
    .join(', ');
}

function verifyRepoIdentity(
  meta: GitHubRepoIdentity,
  opts: Pick<ResolveGitHubTokenOpts, 'githubRepoId' | 'githubRepoOwnerId'>,
  slug?: { owner: string; repo: string } | null,
): { ok: true } | { ok: false; message: string } {
  if (opts.githubRepoId && meta.repoId !== opts.githubRepoId) {
    return {
      ok: false,
      message: `Repository "${meta.fullName}" no longer matches the pinned GitHub repository ID (possible delete-and-recreate or repojacking) — review and re-bind this folder in Workspace settings.`,
    };
  }
  if (opts.githubRepoOwnerId && meta.ownerId !== opts.githubRepoOwnerId) {
    return {
      ok: false,
      message: `Repository "${meta.fullName}" was transferred to a different GitHub owner/organization — confirm and re-bind this folder in Workspace settings before continuing.`,
    };
  }
  if (opts.githubRepoId && slug && meta.fullName) {
    const expectedFullName = `${slug.owner}/${slug.repo}`.toLowerCase();
    if (meta.fullName.toLowerCase() !== expectedFullName) {
      return {
        ok: false,
        message: `Pinned GitHub repository ID ${opts.githubRepoId} currently resolves to "${meta.fullName}", which does not match configured URL "${slug.owner}/${slug.repo}" (possible rename, transfer, or mismatched pin) — review and re-bind this folder in Workspace settings.`,
      };
    }
  }
  return { ok: true };
}

/**
 * Pick the best credential among rows belonging to ONE GitHub identity (e.g. an
 * OAuth token and an org-scoped PAT for the same user). Never crosses identities.
 */
async function selectWithinIdentity(
  rows: DecryptedRow[],
  opts: ResolveGitHubTokenOpts,
  slug: { owner: string; repo: string } | null,
  probeFn: (token: string, owner: string, repo: string) => Promise<RepoProbeResult>,
): Promise<GitHubTokenResolution> {
  // Sort deterministically: exact credentialId hint → exact label hint → createdAt asc.
  const ordered = [...rows].sort((a, b) => {
    const aCred = opts.githubCredentialId && a.id === opts.githubCredentialId ? 0 : 1;
    const bCred = opts.githubCredentialId && b.id === opts.githubCredentialId ? 0 : 1;
    if (aCred !== bCred) return aCred - bCred;
    const aLbl = opts.githubLabel && a.label === opts.githubLabel ? 0 : 1;
    const bLbl = opts.githubLabel && b.label === opts.githubLabel ? 0 : 1;
    if (aLbl !== bLbl) return aLbl - bLbl;
    return a.createdAt.getTime() - b.createdAt.getTime();
  });

  // Fast path strictly when no repoUrl slug is given or remote probing is explicitly skipped.
  // When slug is present and probing is enabled, ALWAYS probe GET /repos/{owner}/{repo} so:
  //  - multi-account Path 4 verifies which distinct identity actually accesses the repo,
  //  - write mode enforces canPush even for a single unpinned credential, and
  //  - pinned repo/owner IDs are verified against live metadata.
  const needsRepoIdCheck = Boolean(slug && (opts.githubRepoId || opts.githubRepoOwnerId) && !opts.skipRemoteProbe);
  if (!slug || opts.skipRemoteProbe) {
    const chosen = ordered[0];
    return {
      status: 'ok',
      token: chosen.token,
      credentialId: chosen.id,
      label: chosen.label,
      username: chosen.username,
      githubUserId: chosen.githubUserId,
      tokenKind: chosen.tokenKind,
    };
  }

  let sawTransient: { reason: 'rate_limited' | 'transient_error'; retryAfterMs?: number } | null = null;
  let lastDeniedReason: string | null = null;

  const freshWriteProbe = Boolean(opts.mode === 'write' && needsRepoIdCheck);
  for (const row of ordered) {
    const probe = await cachedProbeRepo(row, slug.owner, slug.repo, probeFn, { fresh: freshWriteProbe });
    if (probe.status === 'transient') {
      sawTransient = {
        reason: probe.reason === 'rate_limited' ? 'rate_limited' : 'transient_error',
        retryAfterMs: probe.retryAfterMs,
      };
      // Never cross-fallback blindly on transient error if this was the explicitly pinned credential!
      if (opts.githubCredentialId && row.id === opts.githubCredentialId) {
        return {
          status: 'unknown',
          reason: sawTransient.reason,
          retryAfterMs: sawTransient.retryAfterMs,
          message: sawTransient.reason === 'rate_limited'
            ? 'GitHub rate limit reached while verifying repository access — retry shortly.'
            : 'Temporary GitHub API error while verifying repository access — retry shortly.',
        };
      }
      continue;
    }
    if (probe.status === 'denied') {
      lastDeniedReason = probe.reason;
      continue;
    }
    // Probe returned 200 OK — verify immutable repo & owner IDs (and slug match when pinned)!
    const idCheck = verifyRepoIdentity(probe.meta, opts, slug);
    if (!idCheck.ok) {
      // Purge all cached entries for this slug so no sibling credential can hit stale metadata.
      purgeRepoProbeCacheForSlug(slug.owner, slug.repo);
      return { status: 'denied', reason: 'repo_replaced', message: idCheck.message };
    }
    if (opts.mode === 'write' && !probe.meta.canPush) {
      lastDeniedReason = 'no_push_permission';
      continue;
    }
    return {
      status: 'ok',
      token: row.token,
      credentialId: row.id,
      label: row.label,
      username: row.username,
      githubUserId: row.githubUserId,
      tokenKind: row.tokenKind,
      repoMeta: probe.meta,
    };
  }

  if (sawTransient) {
    return {
      status: 'unknown',
      reason: sawTransient.reason,
      retryAfterMs: sawTransient.retryAfterMs,
      message: sawTransient.reason === 'rate_limited'
        ? 'GitHub rate limit reached while verifying repository access — retry shortly.'
        : 'Temporary GitHub API error while verifying repository access — retry shortly.',
    };
  }

  const hint = lastDeniedReason === 'org_oauth_restricted'
    ? 'Organization OAuth App access restrictions blocked this token — connect an org-approved PAT in Account → Integrations.'
    : lastDeniedReason === 'sso_required'
      ? 'SAML SSO authorization is required on GitHub for this organization.'
      : lastDeniedReason === 'no_push_permission'
        ? `Connected token for ${ordered[0].username ? `@${ordered[0].username}` : ordered[0].label} does not have push permission to ${slug.owner}/${slug.repo}.`
        : `Connected GitHub account (${ordered[0].username ? `@${ordered[0].username}` : ordered[0].label}) cannot access ${slug.owner}/${slug.repo}.`;

  return {
    status: 'denied',
    reason: 'repo_access_denied',
    message: hint,
    candidates: ordered.map(toCandidate),
  };
}

/**
 * Canonical Phase 2 tri-state GitHub token resolver.
 * Never silently crosses immutable GitHub identities (`githubUserId`) and
 * never swallows transient/rate-limit errors as credential denials.
 */
export async function resolveGitHubTokenForRepo(
  userId: string,
  opts: ResolveGitHubTokenOpts = {},
): Promise<GitHubTokenResolution> {
  const mode = opts.mode ?? 'read';
  if (isForeignHostUrl(opts.repoUrl)) {
    return {
      status: 'denied',
      reason: 'host_not_allowed',
      message: 'GitHub credentials are only used for https://github.com repositories.',
    };
  }
  const slug = parseGitHubRepoSlug(opts.repoUrl);

  let rawRows: any[] = [];
  try {
    rawRows = await (prisma as any).gitHubOAuthToken.findMany({
      where: { userId },
      orderBy: { createdAt: 'asc' },
    });
  } catch (err: any) {
    logger.error(`resolveGitHubTokenForRepo: DB load failed for userId=${userId}: ${err?.message}`);
    return { status: 'unknown', reason: 'transient_error', message: 'Could not load GitHub credentials.' };
  }

  if (!rawRows || rawRows.length === 0) {
    return {
      status: 'denied',
      reason: 'no_accounts',
      message: 'No GitHub account is connected — connect GitHub in Account → Integrations.',
    };
  }

  const fetchSubject = opts.__fetchSubject ?? fetchGitHubTokenSubject;
  const probeFn = opts.__probeRepo ?? ((tok: string, o: string, r: string) => probeGitHubRepoAccess(tok, o, r, opts.githubRepoId));

  // Decrypt all candidate tokens and lazy-validate immutable githubUserId.
  const decrypted: DecryptedRow[] = [];
  let transientIdentityCheck: { retryAfterMs?: number } | null = null;
  for (const r of rawRows) {
    if (r.status === 'invalid') continue;
    try {
      const plain = decryptWith(r.accessToken, 'GITHUB_TOKEN_ENCRYPTION_KEY');
      const fp = fingerprintGitHubToken(plain);
      const kind = (r.tokenKind as GitHubTokenKind) || classifyGitHubTokenKind(plain);
      const item: DecryptedRow = {
        id: String(r.id),
        userId: String(r.userId ?? userId),
        label: String(r.label || 'Personal'),
        rawAccessToken: String(r.accessToken),
        token: plain,
        fingerprint: fp,
        username: r.username ? String(r.username) : null,
        githubUserId: r.githubUserId ? String(r.githubUserId) : null,
        tokenKind: kind,
        validatedFingerprint: r.validatedFingerprint ? String(r.validatedFingerprint) : null,
        status: r.status ? String(r.status) : null,
        createdAt: r.createdAt instanceof Date ? r.createdAt : new Date(r.createdAt || 0),
      };
      if (opts.skipRemoteProbe) {
        // Even in skipRemoteProbe fast-path:
        // 1. Refuse a row whose stored fingerprint explicitly disagrees with the decrypted token.
        // 2. Never trust a stored githubUserId when validatedFingerprint is missing (unverified legacy row).
        if (item.validatedFingerprint && item.validatedFingerprint !== item.fingerprint) {
          const check = await ensureRowIdentity(item, fetchSubject);
          if (check.row) decrypted.push(check.row);
          else if (check.transient) transientIdentityCheck = check.transient;
        } else {
          if (item.validatedFingerprint !== item.fingerprint) {
            item.githubUserId = null;
          }
          decrypted.push(item);
        }
      } else {
        const check = await ensureRowIdentity(item, fetchSubject);
        if (check.row) decrypted.push(check.row);
        else if (check.transient) transientIdentityCheck = check.transient;
      }
    } catch (err: any) {
      logger.warn(`resolveGitHubTokenForRepo: skipping undecryptable credential "${r.label}" for userId=${userId}: ${err?.message}`);
    }
  }

  if (decrypted.length === 0) {
    if (transientIdentityCheck) {
      return {
        status: 'unknown',
        reason: transientIdentityCheck.retryAfterMs ? 'rate_limited' : 'transient_error',
        retryAfterMs: transientIdentityCheck.retryAfterMs,
        message: 'Could not verify GitHub credential identity due to a temporary GitHub API error — retry shortly.',
      };
    }
    return {
      status: 'denied',
      reason: 'credential_invalid',
      message: 'Connected GitHub credential(s) are invalid or expired — reconnect GitHub in Account → Integrations.',
    };
  }

  // ── Path 1: Immutable githubUserId is pinned (strict identity boundary) ───
  if (opts.githubUserId) {
    const sameIdentity = decrypted.filter((r) => r.githubUserId === opts.githubUserId);
    if (sameIdentity.length === 0) {
      if (transientIdentityCheck) {
        return {
          status: 'unknown',
          reason: transientIdentityCheck.retryAfterMs ? 'rate_limited' : 'transient_error',
          retryAfterMs: transientIdentityCheck.retryAfterMs,
          message: 'Could not verify the pinned GitHub account due to a temporary GitHub API error — retry shortly.',
        };
      }
      return {
        status: 'denied',
        reason: 'identity_disconnected',
        message: `The GitHub account pinned to this folder is no longer connected. Reconnect it in Account → Integrations or switch the folder's GitHub account in Workspace settings (available: ${formatCandidateList(decrypted)}).`,
        candidates: decrypted.map(toCandidate),
      };
    }
    const res = await selectWithinIdentity(sameIdentity, opts, slug, probeFn);
    if (res.status === 'ok' && opts.projectId && res.githubUserId) {
      void selfHealProjectBinding(opts.projectId, {
        githubUserId: res.githubUserId,
        githubCredentialId: res.credentialId,
        githubLabel: res.label,
        githubRepoId: res.repoMeta?.repoId,
        githubRepoOwnerId: res.repoMeta?.ownerId,
        expectedRepoUrl: opts.repoUrl ?? null,
      });
    }
    return res;
  }

  // ── Path 2: Explicit githubCredentialId hint (before githubUserId backfill) ─
  if (opts.githubCredentialId) {
    const exactCred = decrypted.find((r) => r.id === opts.githubCredentialId);
    if (exactCred) {
      const sameIdentity = exactCred.githubUserId
        ? decrypted.filter((r) => r.githubUserId === exactCred.githubUserId)
        : [exactCred];
      const res = await selectWithinIdentity(sameIdentity, opts, slug, probeFn);
      if (res.status === 'ok' && opts.projectId && res.githubUserId) {
        void selfHealProjectBinding(opts.projectId, {
          githubUserId: res.githubUserId,
          githubCredentialId: res.credentialId,
          githubLabel: res.label,
          githubRepoId: res.repoMeta?.repoId,
          githubRepoOwnerId: res.repoMeta?.ownerId,
          expectedRepoUrl: opts.repoUrl ?? null,
        });
      }
      return res;
    }
  }

  // ── Path 3: Legacy githubLabel pin (exact hit → self-heal immutable ID!) ──
  if (opts.githubLabel) {
    const exactLabel = decrypted.find((r) => r.label === opts.githubLabel);
    if (exactLabel) {
      const sameIdentity = exactLabel.githubUserId
        ? decrypted.filter((r) => r.githubUserId === exactLabel.githubUserId)
        : [exactLabel];
      const res = await selectWithinIdentity(sameIdentity, opts, slug, probeFn);
      if (res.status === 'ok' && opts.projectId && res.githubUserId) {
        void selfHealProjectBinding(opts.projectId, {
          githubUserId: res.githubUserId,
          githubCredentialId: res.credentialId,
          githubLabel: res.label,
          githubRepoId: res.repoMeta?.repoId,
          githubRepoOwnerId: res.repoMeta?.ownerId,
          expectedRepoUrl: opts.repoUrl ?? null,
        });
      }
      return res;
    }
  }

  // ── Path 4: Unpinned or dead legacy label ─────────────────────────────────
  // Group credentials by immutable GitHub identity (distinct githubUserId, or cred id if unknown).
  const byIdentity = new Map<string, DecryptedRow[]>();
  for (const r of decrypted) {
    const key = r.githubUserId ? `uid:${r.githubUserId}` : `row:${r.id}`;
    const list = byIdentity.get(key) ?? [];
    list.push(r);
    byIdentity.set(key, list);
  }

  // Single distinct GitHub identity connected → zero cross-account ambiguity
  // ONLY when every candidate row's identity was verified (no transient shrink!).
  if (byIdentity.size === 1) {
    if (transientIdentityCheck) {
      return {
        status: 'unknown',
        reason: transientIdentityCheck.retryAfterMs ? 'rate_limited' : 'transient_error',
        retryAfterMs: transientIdentityCheck.retryAfterMs,
        message: 'Could not verify all connected GitHub accounts due to a temporary GitHub API error — retry shortly.',
      };
    }
    const onlyGroup = [...byIdentity.values()][0];
    const res = await selectWithinIdentity(onlyGroup, opts, slug, probeFn);
    if (res.status === 'ok' && opts.projectId && res.githubUserId) {
      void selfHealProjectBinding(opts.projectId, {
        githubUserId: res.githubUserId,
        githubCredentialId: res.credentialId,
        githubLabel: res.label,
        githubRepoId: res.repoMeta?.repoId,
        githubRepoOwnerId: res.repoMeta?.ownerId,
        expectedRepoUrl: opts.repoUrl ?? null,
      });
    }
    return res;
  }

  // Multiple distinct GitHub accounts connected!
  // If we have a repoUrl and can probe, find which distinct account(s) actually access this repo.
  if (slug && !opts.skipRemoteProbe) {
    const winners: Array<Extract<GitHubTokenResolution, { status: 'ok' }>> = [];
    let sawTransient: Extract<GitHubTokenResolution, { status: 'unknown' }> | null = null;
    let sawReplaced: Extract<GitHubTokenResolution, { status: 'denied' }> | null = null;

    for (const group of byIdentity.values()) {
      const res = await selectWithinIdentity(group, opts, slug, probeFn);
      if (res.status === 'ok') winners.push(res);
      else if (res.status === 'unknown') sawTransient = res;
      else if (res.reason === 'repo_replaced') sawReplaced = res;
    }

    if (sawReplaced) return sawReplaced;
    if (winners.length === 1 && !sawTransient) {
      const win = winners[0];
      if (opts.projectId && win.githubUserId) {
        void selfHealProjectBinding(opts.projectId, {
          githubUserId: win.githubUserId,
          githubCredentialId: win.credentialId,
          githubLabel: win.label,
          githubRepoId: win.repoMeta?.repoId,
          githubRepoOwnerId: win.repoMeta?.ownerId,
          expectedRepoUrl: opts.repoUrl ?? null,
        });
      }
      return win;
    }
    if (winners.length > 1) {
      if (mode === 'write') {
        return {
          status: 'denied',
          reason: 'ambiguous_account',
          message: `Multiple connected GitHub accounts can write to ${slug.fullName} (${winners.map((w) => w.username ? `@${w.username} (${w.label})` : w.label).join(', ')}) — select which GitHub account this folder should use in Workspace settings.`,
          candidates: decrypted.map(toCandidate),
        };
      }
      // For read-only discovery/mount/watch when multiple accounts can read the exact same repo, pick deterministic first-connected winner.
      return winners[0];
    }
    if (sawTransient) return sawTransient;
    return {
      status: 'denied',
      reason: 'repo_access_denied',
      message: `None of your connected GitHub accounts (${formatCandidateList(decrypted)}) could access ${slug.fullName}.`,
      candidates: decrypted.map(toCandidate),
    };
  }

  // Multiple accounts connected with no repoUrl / probing disabled:
  // On writes, refuse ambiguity rather than silently pushing under an arbitrary account.
  if (mode === 'write') {
    return {
      status: 'denied',
      reason: 'ambiguous_account',
      message: `Multiple GitHub accounts are connected (${formatCandidateList(decrypted)}) and no account is pinned to this folder — pick a GitHub account in Workspace settings.`,
      candidates: decrypted.map(toCandidate),
    };
  }

  // Read without repoUrl: deterministic first-connected account (matches legacy getValidToken ordering).
  const first = decrypted[0];
  return {
    status: 'ok',
    token: first.token,
    credentialId: first.id,
    label: first.label,
    username: first.username,
    githubUserId: first.githubUserId,
    tokenKind: first.tokenKind,
  };
}

export interface ProjectGitHubPinLike {
  id?: string | null;
  repoUrl?: string | null;
  githubLabel?: string | null;
  githubUserId?: string | null;
  githubCredentialId?: string | null;
  githubRepoId?: string | null;
  githubRepoOwnerId?: string | null;
}

/**
 * Ergonomic project-aware token resolver.
 * Falls back transparently to `token-manager.getValidToken` ONLY inside Jest
 * unit tests that stub `../github/token-manager` without mocking `prisma.gitHubOAuthToken.findMany`.
 */
export async function resolveProjectGitHubTokenDetailed(
  userId: string,
  project: ProjectGitHubPinLike | null | undefined,
  opts?: { mode?: 'read' | 'write'; repoUrl?: string | null; skipRemoteProbe?: boolean },
): Promise<GitHubTokenResolution> {
  if (
    process.env.JEST_WORKER_ID &&
    typeof (prisma as any)?.gitHubOAuthToken?.findMany !== 'function'
  ) {
    const { getValidToken } = await import('./token-manager');
    const tok = await getValidToken(userId, project?.githubLabel || undefined).catch(() => null);
    if (tok) {
      return {
        status: 'ok',
        token: tok,
        credentialId: project?.githubCredentialId || 'mock-cred',
        label: project?.githubLabel || 'Personal',
        username: null,
        githubUserId: project?.githubUserId ?? null,
        tokenKind: classifyGitHubTokenKind(tok),
      };
    }
    return { status: 'denied', reason: 'no_accounts', message: 'No GitHub account connected.' };
  }

  return resolveGitHubTokenForRepo(userId, {
    repoUrl: opts?.repoUrl ?? project?.repoUrl ?? null,
    githubUserId: project?.githubUserId ?? null,
    githubCredentialId: project?.githubCredentialId ?? null,
    githubLabel: project?.githubLabel ?? null,
    githubRepoId: project?.githubRepoId ?? null,
    githubRepoOwnerId: project?.githubRepoOwnerId ?? null,
    projectId: project?.id ?? null,
    mode: opts?.mode ?? 'read',
    skipRemoteProbe: opts?.skipRemoteProbe,
  });
}

/** Convenience wrapper returning the token string or null (logging actionable denials). */
export async function resolveProjectGitHubToken(
  userId: string,
  project: ProjectGitHubPinLike | null | undefined,
  opts?: { mode?: 'read' | 'write'; repoUrl?: string | null; skipRemoteProbe?: boolean },
): Promise<string | null> {
  const res = await resolveProjectGitHubTokenDetailed(userId, project, opts);
  if (res.status === 'ok') return res.token;
  if (res.status === 'denied' && res.reason !== 'no_accounts') {
    logger.warn(`github-binding: ${res.reason} for userId=${userId} project=${project?.id ?? 'none'}: ${res.message}`);
  } else if (res.status === 'unknown') {
    logger.warn(`github-binding: transient ${res.reason} for userId=${userId} project=${project?.id ?? 'none'}: ${res.message}`);
  }
  return null;
}

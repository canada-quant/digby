/**
 * Unit tests for Phase 2 GitHub Identity & Credential Binding (`github-binding.service.ts`).
 *
 * Pins every Frontier Council Phase 2 invariant:
 *  1. Immutable `githubUserId` pinning survives label rename / reconnect under a new label.
 *  2. Strict cross-identity isolation: when pinned `githubUserId` is disconnected,
 *     NEVER silently fall back to a different GitHub user's token (returns `denied: identity_disconnected`).
 *  3. Same-identity multi-token resolution (Case b): OAuth token blocked by org
 *     restrictions (`403 org_oauth_restricted`) cleanly selects the SAME user's
 *     org-approved PAT without crossing identities.
 *  4. Token fingerprint mismatch detection (blue/green or label overwrite):
 *     re-validates `GET /user` and rejects identity mismatch instead of leaking credentials.
 *  5. Repository identity protection: `githubRepoId` mismatch or `githubRepoOwnerId`
 *     change (transfer/repojacking) returns `denied: repo_replaced`.
 *  6. Tri-state transience: `429` / rate-limit / `5xx` returns `unknown` (never cached
 *     as negative, never causes silent account switch).
 *  7. Multi-account ambiguity on unpinned/dead-label writes returns `denied: ambiguous_account`.
 *  8. Host boundary: non-github.com URLs return `denied: host_not_allowed`.
 */

const mockFindMany = jest.fn();
const mockUpdate = jest.fn();
const mockUpdateMany = jest.fn();
const mockExecuteRaw = jest.fn();
const mockDecrypt = jest.fn((enc: string) => enc.replace(/^enc:/, ''));

jest.mock('../../../config/database', () => ({
  __esModule: true,
  default: {
    gitHubOAuthToken: {
      findMany: (...a: any[]) => mockFindMany(...a),
      update: (...a: any[]) => mockUpdate(...a),
      updateMany: (...a: any[]) => mockUpdateMany(...a),
    },
    $executeRaw: (...a: any[]) => mockExecuteRaw(...a),
  },
}));
jest.mock('../google/crypto', () => ({
  decryptWith: (enc: string) => mockDecrypt(enc),
}));
jest.mock('../../../utils/logger', () => ({
  __esModule: true,
  default: { info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() },
}));

import {
  classifyGitHubTokenKind,
  fingerprintGitHubToken,
  parseGitHubRepoSlug,
  resolveGitHubTokenForRepo,
  __resetGitHubBindingCachesForTests,
  type RepoProbeResult,
  type SubjectLookupResult,
} from './github-binding.service';

const ALICE_OAUTH = 'gho_alice_oauth_token_111111111111111111';
const ALICE_PAT = 'github_pat_alice_org_pat_222222222222222';
const BOB_OAUTH = 'gho_bob_work_oauth_token_333333333333333';

function mkRow(over: Record<string, any>) {
  const plain = over.plain || ALICE_OAUTH;
  const fp = fingerprintGitHubToken(plain);
  return {
    id: over.id ?? 'cred-1',
    userId: over.userId ?? 'u-1',
    label: over.label ?? 'Personal',
    accessToken: `enc:${plain}`,
    username: over.username ?? 'alice',
    githubUserId: over.githubUserId === undefined ? '1001' : over.githubUserId,
    tokenKind: over.tokenKind ?? classifyGitHubTokenKind(plain),
    validatedFingerprint: over.validatedFingerprint === undefined ? fp : over.validatedFingerprint,
    status: over.status ?? 'active',
    createdAt: over.createdAt ?? new Date('2026-01-01T00:00:00Z'),
  };
}

beforeEach(() => {
  jest.clearAllMocks();
  __resetGitHubBindingCachesForTests();
  mockUpdate.mockResolvedValue({});
  mockExecuteRaw.mockResolvedValue(1);
});

describe('pure helpers', () => {
  it('classifyGitHubTokenKind classifies strictly by token prefix', () => {
    expect(classifyGitHubTokenKind('gho_abc')).toBe('oauth_app');
    expect(classifyGitHubTokenKind('ghp_abc')).toBe('pat_classic');
    expect(classifyGitHubTokenKind('github_pat_abc')).toBe('pat_fine_grained');
    expect(classifyGitHubTokenKind('ghu_abc')).toBe('app_user');
    expect(classifyGitHubTokenKind('legacy_hex')).toBe('unknown');
  });

  it('parseGitHubRepoSlug allows github.com https URLs and owner/repo slugs, rejects foreign hosts', () => {
    expect(parseGitHubRepoSlug('https://github.com/canada-quant/digby.git')).toEqual({
      host: 'github.com', owner: 'canada-quant', repo: 'digby', fullName: 'canada-quant/digby',
    });
    expect(parseGitHubRepoSlug('canada-quant/digby')).toEqual({
      host: 'github.com', owner: 'canada-quant', repo: 'digby', fullName: 'canada-quant/digby',
    });
    expect(parseGitHubRepoSlug('https://gitlab.com/acme/app.git')).toBeNull();
    expect(parseGitHubRepoSlug('http://github.com/acme/app.git')).toBeNull();
  });
});

describe('resolveGitHubTokenForRepo (Phase 2 tri-state identity resolver)', () => {
  it('rejects non-github.com hosts immediately without touching credentials', async () => {
    const res = await resolveGitHubTokenForRepo('u-1', {
      repoUrl: 'https://gitlab.com/acme/private.git',
      mode: 'write',
    });
    expect(res.status).toBe('denied');
    if (res.status === 'denied') expect(res.reason).toBe('host_not_allowed');
    expect(mockFindMany).not.toHaveBeenCalled();
  });

  it('resolves by immutable githubUserId even after the user renames/reconnects under a completely different label', async () => {
    mockFindMany.mockResolvedValue([
      mkRow({ id: 'cred-bob', label: 'Personal', username: 'bob', githubUserId: '2002', plain: BOB_OAUTH, createdAt: new Date('2026-01-01') }),
      mkRow({ id: 'cred-alice', label: 'Reconnected-New-Label', username: 'alice', githubUserId: '1001', plain: ALICE_OAUTH, createdAt: new Date('2026-02-01') }),
    ]);

    const res = await resolveGitHubTokenForRepo('u-1', {
      repoUrl: 'https://github.com/alice/app.git',
      githubUserId: '1001',
      githubLabel: 'Old-Deleted-Label',
      mode: 'write',
      skipRemoteProbe: true,
    });

    expect(res.status).toBe('ok');
    if (res.status === 'ok') {
      expect(res.token).toBe(ALICE_OAUTH);
      expect(res.githubUserId).toBe('1001');
      expect(res.label).toBe('Reconnected-New-Label');
    }
  });

  it('NEVER silently falls back to a different GitHub user when the pinned githubUserId is disconnected', async () => {
    mockFindMany.mockResolvedValue([
      mkRow({ id: 'cred-bob', label: 'Work', username: 'bob', githubUserId: '2002', plain: BOB_OAUTH }),
    ]);

    const res = await resolveGitHubTokenForRepo('u-1', {
      repoUrl: 'https://github.com/alice/app.git',
      githubUserId: '1001',
      mode: 'write',
      skipRemoteProbe: true,
    });

    expect(res.status).toBe('denied');
    if (res.status === 'denied') {
      expect(res.reason).toBe('identity_disconnected');
      expect(res.message).toContain('no longer connected');
      expect(res.candidates).toHaveLength(1);
      expect(res.candidates?.[0]?.username).toBe('bob');
    }
  });

  it('same-identity multi-token (Case b): selects Alice org PAT when Alice OAuth is blocked by org OAuth restrictions', async () => {
    mockFindMany.mockResolvedValue([
      mkRow({ id: 'cred-alice-oauth', label: 'Personal', username: 'alice', githubUserId: '1001', plain: ALICE_OAUTH }),
      mkRow({ id: 'cred-alice-pat', label: 'Org PAT', username: 'alice', githubUserId: '1001', plain: ALICE_PAT }),
    ]);
    const probeRepo = jest.fn(async (tok: string): Promise<RepoProbeResult> => {
      if (tok === ALICE_OAUTH) return { status: 'denied', reason: 'org_oauth_restricted' };
      return {
        status: 'ok',
        meta: { repoId: '999', ownerId: '500', fullName: 'org/secret', defaultBranch: 'main', private: true, canPush: true },
      };
    });

    const res = await resolveGitHubTokenForRepo('u-1', {
      repoUrl: 'https://github.com/org/secret.git',
      githubUserId: '1001',
      mode: 'write',
      __probeRepo: probeRepo,
    });

    expect(res.status).toBe('ok');
    if (res.status === 'ok') {
      expect(res.token).toBe(ALICE_PAT);
      expect(res.credentialId).toBe('cred-alice-pat');
      expect(res.tokenKind).toBe('pat_fine_grained');
      expect(res.repoMeta?.repoId).toBe('999');
    }
  });

  it('detects token fingerprint mismatch (blue/green label overwrite) and re-validates GET /user to block cross-account bleed', async () => {
    // Row says githubUserId='1001' (Alice), but its encrypted token was overwritten with Bob's token!
    mockFindMany.mockResolvedValue([
      mkRow({
        id: 'cred-1',
        label: 'Personal',
        username: 'alice',
        githubUserId: '1001',
        plain: BOB_OAUTH,
        validatedFingerprint: fingerprintGitHubToken(ALICE_OAUTH), // stale Alice fingerprint!
      }),
    ]);
    const fetchSubject = jest.fn(async (): Promise<SubjectLookupResult> => ({
      status: 'ok',
      githubUserId: '2002', // Bob!
      login: 'bob',
    }));

    const res = await resolveGitHubTokenForRepo('u-1', {
      repoUrl: 'https://github.com/alice/app.git',
      githubUserId: '1001',
      mode: 'write',
      __fetchSubject: fetchSubject,
    });

    expect(fetchSubject).toHaveBeenCalledWith(BOB_OAUTH);
    expect(res.status).toBe('denied');
    if (res.status === 'denied') expect(res.reason).toBe('identity_disconnected');
  });

  it('returns denied(repo_replaced) when pinned githubRepoId or githubRepoOwnerId no longer matches (repojacking / transfer)', async () => {
    mockFindMany.mockResolvedValue([
      mkRow({ id: 'cred-alice', label: 'Personal', username: 'alice', githubUserId: '1001', plain: ALICE_OAUTH }),
    ]);
    const probeRepo = jest.fn(async (): Promise<RepoProbeResult> => ({
      status: 'ok',
      meta: { repoId: '77777', ownerId: '500', fullName: 'alice/app', defaultBranch: 'main', private: true, canPush: true },
    }));

    const res = await resolveGitHubTokenForRepo('u-1', {
      repoUrl: 'https://github.com/alice/app.git',
      githubUserId: '1001',
      githubRepoId: '11111', // different repo ID!
      mode: 'write',
      __probeRepo: probeRepo,
    });

    expect(res.status).toBe('denied');
    if (res.status === 'denied') expect(res.reason).toBe('repo_replaced');
  });

  it('returns unknown(rate_limited) on 429 and does NOT cache transient failures or switch credentials', async () => {
    mockFindMany.mockResolvedValue([
      mkRow({ id: 'cred-alice', label: 'Personal', username: 'alice', githubUserId: '1001', plain: ALICE_OAUTH }),
      mkRow({ id: 'cred-alice-pat', label: 'Org PAT', username: 'alice', githubUserId: '1001', plain: ALICE_PAT }),
    ]);
    let calls = 0;
    const probeRepo = jest.fn(async (): Promise<RepoProbeResult> => {
      calls++;
      if (calls === 1) return { status: 'transient', reason: 'rate_limited', retryAfterMs: 30_000 };
      return {
        status: 'ok',
        meta: { repoId: '10', ownerId: '20', fullName: 'alice/app', defaultBranch: 'main', private: false, canPush: true },
      };
    });

    // First call hits rate-limit on pinned credential → returns unknown (never switches to PAT!)
    const r1 = await resolveGitHubTokenForRepo('u-1', {
      repoUrl: 'https://github.com/alice/app.git',
      githubUserId: '1001',
      githubCredentialId: 'cred-alice',
      mode: 'write',
      __probeRepo: probeRepo,
    });
    expect(r1.status).toBe('unknown');
    if (r1.status === 'unknown') {
      expect(r1.reason).toBe('rate_limited');
      expect(r1.retryAfterMs).toBe(30_000);
    }

    // Second call succeeds immediately because transient was NEVER negative-cached!
    const r2 = await resolveGitHubTokenForRepo('u-1', {
      repoUrl: 'https://github.com/alice/app.git',
      githubUserId: '1001',
      githubCredentialId: 'cred-alice',
      mode: 'write',
      __probeRepo: probeRepo,
    });
    expect(r2.status).toBe('ok');
    expect(probeRepo).toHaveBeenCalledTimes(2);
  });

  it('refuses ambiguous unpinned write when >1 distinct GitHub accounts both have push access', async () => {
    mockFindMany.mockResolvedValue([
      mkRow({ id: 'cred-alice', label: 'Personal', username: 'alice', githubUserId: '1001', plain: ALICE_OAUTH }),
      mkRow({ id: 'cred-bob', label: 'Work', username: 'bob', githubUserId: '2002', plain: BOB_OAUTH }),
    ]);
    const probeRepo = jest.fn(async (): Promise<RepoProbeResult> => ({
      status: 'ok',
      meta: { repoId: '55', ownerId: '66', fullName: 'shared/repo', defaultBranch: 'main', private: true, canPush: true },
    }));

    const res = await resolveGitHubTokenForRepo('u-1', {
      repoUrl: 'https://github.com/shared/repo.git',
      mode: 'write',
      __probeRepo: probeRepo,
    });

    expect(res.status).toBe('denied');
    if (res.status === 'denied') expect(res.reason).toBe('ambiguous_account');
  });

  it('auto-selects and self-heals when a legacy dead label exists but only 1 distinct GitHub account is connected', async () => {
    mockFindMany.mockResolvedValue([
      mkRow({ id: 'cred-alice', label: 'NewPersonal', username: 'alice', githubUserId: '1001', plain: ALICE_OAUTH }),
    ]);

    const res = await resolveGitHubTokenForRepo('u-1', {
      projectId: 'proj-legacy',
      repoUrl: 'https://github.com/alice/app.git',
      githubLabel: 'Dead-Old-Label',
      mode: 'write',
      skipRemoteProbe: true,
    });

    expect(res.status).toBe('ok');
    if (res.status === 'ok') {
      expect(res.token).toBe(ALICE_OAUTH);
      expect(res.githubUserId).toBe('1001');
    }
    expect(mockExecuteRaw).toHaveBeenCalledTimes(1);
  });

  it('fails closed to unknown(transient_error) when fingerprint mismatches and GET /user hits a transient 5xx', async () => {
    mockFindMany.mockResolvedValue([
      mkRow({
        id: 'cred-1',
        label: 'Personal',
        username: 'alice',
        githubUserId: '1001',
        plain: BOB_OAUTH,
        validatedFingerprint: fingerprintGitHubToken(ALICE_OAUTH), // mismatched!
      }),
    ]);
    const fetchSubject = jest.fn(async (): Promise<SubjectLookupResult> => ({ status: 'transient' }));

    const res = await resolveGitHubTokenForRepo('u-1', {
      repoUrl: 'https://github.com/alice/app.git',
      githubUserId: '1001',
      mode: 'write',
      __fetchSubject: fetchSubject,
    });

    expect(res.status).toBe('unknown');
    if (res.status === 'unknown') expect(res.reason).toBe('transient_error');
  });

  it('does NOT auto-select sole verified account on dead label when another account had a transient /user check', async () => {
    mockFindMany.mockResolvedValue([
      mkRow({ id: 'cred-alice', label: 'Personal', username: 'alice', githubUserId: '1001', plain: ALICE_OAUTH }),
      mkRow({ id: 'cred-bob', label: 'Work', username: 'bob', githubUserId: null, validatedFingerprint: null, plain: BOB_OAUTH }),
    ]);
    const fetchSubject = jest.fn(async (): Promise<SubjectLookupResult> => ({ status: 'transient', retryAfterMs: 15_000 }));

    const res = await resolveGitHubTokenForRepo('u-1', {
      projectId: 'proj-legacy',
      repoUrl: 'https://github.com/org/repo.git',
      githubLabel: 'Dead-Old-Label',
      mode: 'write',
      __fetchSubject: fetchSubject,
    });

    expect(res.status).toBe('unknown');
    if (res.status === 'unknown') expect(res.reason).toBe('rate_limited');
    expect(mockExecuteRaw).not.toHaveBeenCalled();
  });

  it('fails closed in fingerprintGitHubToken when GITHUB_TOKEN_ENCRYPTION_KEY is missing outside test env', () => {
    const prevKey = process.env.GITHUB_TOKEN_ENCRYPTION_KEY;
    const prevWorker = process.env.JEST_WORKER_ID;
    const prevNodeEnv = process.env.NODE_ENV;
    try {
      delete process.env.GITHUB_TOKEN_ENCRYPTION_KEY;
      delete process.env.JEST_WORKER_ID;
      process.env.NODE_ENV = 'production';
      expect(() => fingerprintGitHubToken(ALICE_OAUTH)).toThrow(/GITHUB_TOKEN_ENCRYPTION_KEY/);
    } finally {
      if (prevKey !== undefined) process.env.GITHUB_TOKEN_ENCRYPTION_KEY = prevKey;
      if (prevWorker !== undefined) process.env.JEST_WORKER_ID = prevWorker;
      if (prevNodeEnv !== undefined) process.env.NODE_ENV = prevNodeEnv;
    }
  });

  it('guards 200 OK identity backfill CAS against resurrecting an invalidated row (NULL-safe OR)', async () => {
    mockFindMany.mockResolvedValue([
      mkRow({ id: 'cred-1', label: 'Personal', username: 'alice', githubUserId: null, validatedFingerprint: null, plain: ALICE_OAUTH }),
    ]);
    const fetchSubject = jest.fn(async (): Promise<SubjectLookupResult> => ({
      status: 'ok',
      githubUserId: '1001',
      login: 'alice',
    }));

    const probeRepo = jest.fn(async (): Promise<RepoProbeResult> => ({
      status: 'ok',
      meta: { repoId: '10', ownerId: '20', fullName: 'alice/app', defaultBranch: 'main', private: true, canPush: true },
    }));

    const res = await resolveGitHubTokenForRepo('u-1', {
      repoUrl: 'https://github.com/alice/app.git',
      mode: 'read',
      __fetchSubject: fetchSubject,
      __probeRepo: probeRepo,
    });

    expect(res.status).toBe('ok');
    expect(mockUpdateMany).toHaveBeenCalledWith(expect.objectContaining({
      where: expect.objectContaining({
        id: 'cred-1',
        OR: [{ status: null }, { status: { not: 'invalid' } }],
      }),
    }));
  });

  it('bypasses stale positive probe cache on pinned writes and purges slug cache on repo_replaced', async () => {
    mockFindMany.mockResolvedValue([
      mkRow({ id: 'cred-1', label: 'Personal', username: 'alice', githubUserId: '1001', plain: ALICE_OAUTH }),
      mkRow({ id: 'cred-2', label: 'Org PAT', username: 'alice', githubUserId: '1001', tokenKind: 'pat_fine_grained', plain: ALICE_PAT }),
    ]);
    let call = 0;
    const probeRepo = jest.fn(async (): Promise<RepoProbeResult> => {
      call++;
      if (call === 1) {
        // First read populates positive cache with pinned repoId 999
        return { status: 'ok', meta: { repoId: '999', ownerId: '50', fullName: 'alice/app', defaultBranch: 'main', private: true, canPush: true } };
      }
      // Repo was deleted & recreated under new repoId 777 before write!
      return { status: 'ok', meta: { repoId: '777', ownerId: '50', fullName: 'alice/app', defaultBranch: 'main', private: true, canPush: true } };
    });

    const firstRead = await resolveGitHubTokenForRepo('u-1', {
      repoUrl: 'https://github.com/alice/app.git',
      githubUserId: '1001',
      githubRepoId: '999',
      mode: 'read',
      __probeRepo: probeRepo,
    });
    expect(firstRead.status).toBe('ok');
    expect(probeRepo).toHaveBeenCalledTimes(1);

    const writeCheck = await resolveGitHubTokenForRepo('u-1', {
      repoUrl: 'https://github.com/alice/app.git',
      githubUserId: '1001',
      githubRepoId: '999',
      mode: 'write',
      __probeRepo: probeRepo,
    });
    expect(writeCheck.status).toBe('denied');
    if (writeCheck.status === 'denied') expect(writeCheck.reason).toBe('repo_replaced');
    expect(probeRepo).toHaveBeenCalledTimes(2);
  });

  it('never trusts unverified legacy githubUserId or calls selfHealProjectBinding when validatedFingerprint is null under skipRemoteProbe', async () => {
    mockFindMany.mockResolvedValue([
      mkRow({ id: 'cred-1', label: 'Personal', username: 'alice', githubUserId: '1001', validatedFingerprint: null, plain: ALICE_OAUTH }),
    ]);
    const pinnedRes = await resolveGitHubTokenForRepo('u-1', {
      projectId: 'proj-1',
      repoUrl: 'https://github.com/alice/app.git',
      githubUserId: '1001',
      mode: 'read',
      skipRemoteProbe: true,
    });
    expect(pinnedRes.status).toBe('denied');
    expect(mockExecuteRaw).not.toHaveBeenCalled();

    const legacyLabelRes = await resolveGitHubTokenForRepo('u-1', {
      projectId: 'proj-1',
      repoUrl: 'https://github.com/alice/app.git',
      githubLabel: 'Personal',
      mode: 'read',
      skipRemoteProbe: true,
    });
    expect(legacyLabelRes.status).toBe('ok');
    expect(mockExecuteRaw).not.toHaveBeenCalled();
  });

  it('probes each identity group on legacy unpinned multi-account projects so the sole authorized account wins on both write and read', async () => {
    // Bob was connected first, Alice second; only Alice has access to alice/private-app.
    mockFindMany.mockResolvedValue([
      mkRow({ id: 'cred-bob', label: 'Work', username: 'bob', githubUserId: '2002', plain: BOB_OAUTH, createdAt: new Date('2026-01-01T00:00:00Z') }),
      mkRow({ id: 'cred-alice', label: 'Personal', username: 'alice', githubUserId: '1001', plain: ALICE_OAUTH, createdAt: new Date('2026-02-01T00:00:00Z') }),
    ]);
    const probeRepo = jest.fn(async (tok: string): Promise<RepoProbeResult> => {
      if (tok === ALICE_OAUTH) {
        return {
          status: 'ok',
          meta: { repoId: '4242', ownerId: '1001', fullName: 'alice/private-app', defaultBranch: 'main', private: true, canPush: true },
        };
      }
      return { status: 'denied', reason: 'not_found' };
    });

    const writeRes = await resolveGitHubTokenForRepo('u-1', {
      repoUrl: 'https://github.com/alice/private-app.git',
      mode: 'write',
      __probeRepo: probeRepo,
    });
    expect(writeRes.status).toBe('ok');
    if (writeRes.status === 'ok') {
      expect(writeRes.token).toBe(ALICE_OAUTH);
      expect(writeRes.githubUserId).toBe('1001');
      expect(writeRes.credentialId).toBe('cred-alice');
    }

    __resetGitHubBindingCachesForTests();
    const readRes = await resolveGitHubTokenForRepo('u-1', {
      repoUrl: 'https://github.com/alice/private-app.git',
      mode: 'read',
      __probeRepo: probeRepo,
    });
    expect(readRes.status).toBe('ok');
    if (readRes.status === 'ok') {
      expect(readRes.token).toBe(ALICE_OAUTH);
      expect(readRes.githubUserId).toBe('1001');
      expect(readRes.credentialId).toBe('cred-alice');
    }
  });

  it('enforces canPush on single-credential unpinned writes when remote probing is active', async () => {
    mockFindMany.mockResolvedValue([
      mkRow({ id: 'cred-alice', label: 'Personal', username: 'alice', githubUserId: '1001', plain: ALICE_OAUTH }),
    ]);
    const probeRepo = jest.fn(async (): Promise<RepoProbeResult> => ({
      status: 'ok',
      meta: { repoId: '888', ownerId: '999', fullName: 'upstream/readonly', defaultBranch: 'main', private: false, canPush: false },
    }));

    const res = await resolveGitHubTokenForRepo('u-1', {
      repoUrl: 'https://github.com/upstream/readonly.git',
      mode: 'write',
      __probeRepo: probeRepo,
    });
    expect(res.status).toBe('denied');
    if (res.status === 'denied') {
      expect(res.reason).toBe('repo_access_denied');
      expect(res.message).toContain('does not have push permission');
    }
  });

  it('returns denied(repo_replaced) when pinned githubRepoId resolves to a different owner/repo slug (rename or mismatched pin)', async () => {
    mockFindMany.mockResolvedValue([
      mkRow({ id: 'cred-alice', label: 'Personal', username: 'alice', githubUserId: '1001', plain: ALICE_OAUTH }),
    ]);
    const probeRepo = jest.fn(async (): Promise<RepoProbeResult> => ({
      status: 'ok',
      meta: { repoId: '999', ownerId: '50', fullName: 'alice/renamed-repo', defaultBranch: 'main', private: true, canPush: true },
    }));

    const res = await resolveGitHubTokenForRepo('u-1', {
      repoUrl: 'https://github.com/alice/app.git',
      githubUserId: '1001',
      githubRepoId: '999',
      githubRepoOwnerId: '50',
      mode: 'write',
      __probeRepo: probeRepo,
    });
    expect(res.status).toBe('denied');
    if (res.status === 'denied') {
      expect(res.reason).toBe('repo_replaced');
      expect(res.message).toContain('alice/renamed-repo');
    }
  });
});

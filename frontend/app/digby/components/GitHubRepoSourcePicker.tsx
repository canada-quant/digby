'use client';

/**
 * Shared connection-aware GitHub repository picker (Phase 2 consolidation).
 *
 * Replaces the duplicate `ImportProjectDialog` modal across both the New Folder
 * dialog (`app/digby/page.tsx`) and the Folder Workspace tab
 * (`app/digby/projects/[id]/page.tsx`). Preserves explicit account/credential
 * selection when a user connects multiple GitHub accounts (Personal vs Work) or
 * multiple tokens for the same login (OAuth + org-scoped PAT), binding immutable
 * `githubUserId`, `githubCredentialId`, `githubRepoId`, and `githubRepoOwnerId`.
 */

import { useEffect, useMemo, useState } from 'react';
import { Github, Loader2, Check } from 'lucide-react';
import { codingApi, type GithubAccountSummary, type GithubRepo } from '@/lib/api/coding';
import { Input } from '@/components/ui/input';
import { LoadErrorState } from '@/components/ui/load-error-state';
import { cn } from '@/lib/utils';

export interface SelectedGitHubRepoWorkspace {
  repoUrl: string;
  name: string;
  fullName: string;
  defaultBranch: string;
  provider: 'github';
  githubLabel: string;
  githubCredentialId: string | null;
  githubUserId: string | null;
  githubUsername: string | null;
  githubRepoId: string | null;
  githubRepoOwnerId: string | null;
}

export function formatAccountDisplay(a: Pick<GithubAccountSummary, 'label' | 'username' | 'tokenKind'>): string {
  const kindSuffix =
    a.tokenKind === 'pat_fine_grained'
      ? ' · Fine-grained PAT'
      : a.tokenKind === 'pat_classic'
        ? ' · Classic PAT'
        : a.tokenKind === 'oauth_app'
          ? ' · OAuth'
          : '';
  return a.username ? `@${a.username} (${a.label}${kindSuffix})` : `${a.label}${kindSuffix}`;
}

export function GitHubRepoSourcePicker({
  selectedUrl,
  disabled,
  onSelect,
  preloaded,
}: {
  selectedUrl?: string | null;
  disabled?: boolean;
  onSelect: (repo: SelectedGitHubRepoWorkspace) => void;
  /** Optional already-fetched repo list from parent so we avoid duplicate API calls. */
  preloaded?: { connected: boolean; accounts: GithubAccountSummary[]; repos: GithubRepo[] } | null;
}) {
  const [repos, setRepos] = useState<GithubRepo[]>(preloaded?.repos ?? []);
  const [accounts, setAccounts] = useState<GithubAccountSummary[]>(preloaded?.accounts ?? []);
  const [connected, setConnected] = useState<boolean>(preloaded?.connected ?? true);
  const [loading, setLoading] = useState<boolean>(!preloaded);
  const [loadError, setLoadError] = useState(false);
  const [filter, setFilter] = useState('');
  const [selectedCredKey, setSelectedCredKey] = useState<string>('all');

  const load = () => {
    setLoading(true);
    setLoadError(false);
    codingApi.listGithubRepos()
      .then((r) => {
        setConnected(r.connected);
        setRepos(r.repos);
        setAccounts(r.accounts ?? []);
      })
      .catch(() => setLoadError(true))
      .finally(() => setLoading(false));
  };

  useEffect(() => {
    if (preloaded) {
      setConnected(preloaded.connected);
      setRepos(preloaded.repos);
      setAccounts(preloaded.accounts);
      setLoading(false);
      return;
    }
    load();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [preloaded]);

  const credKeyOf = (a: Pick<GithubAccountSummary, 'id' | 'label'>) => a.id || `label:${a.label}`;

  // Expand repos by matching credential when user filters by a specific connection
  // or when a repo is visible under >1 credential so every choice is explicit.
  const { rows, totalMatching } = useMemo(() => {
    const q = filter.trim().toLowerCase();
    const out: Array<{ repo: GithubRepo; cred: GithubAccountSummary; rowKey: string }> = [];
    for (const r of repos) {
      if (q && !r.fullName.toLowerCase().includes(q)) continue;
      const creds: GithubAccountSummary[] =
        r.availableCredentials && r.availableCredentials.length > 0
          ? r.availableCredentials
          : [{
              id: r.githubCredentialId ?? null,
              label: r.githubLabel,
              username: r.githubUsername ?? null,
              githubUserId: r.githubUserId ?? null,
              tokenKind: r.tokenKind ?? null,
            }];
      for (const cred of creds) {
        const ck = credKeyOf(cred);
        if (selectedCredKey !== 'all' && ck !== selectedCredKey) continue;
        out.push({ repo: r, cred, rowKey: `${r.fullName}::${ck}` });
      }
    }
    return { rows: out.slice(0, 50), totalMatching: out.length };
  }, [repos, filter, selectedCredKey]);

  if (loading) {
    return (
      <div className="flex items-center justify-center py-5">
        <Loader2 className="size-4 animate-spin text-muted-foreground" />
      </div>
    );
  }
  if (loadError) {
    return <LoadErrorState className="py-3" message="Couldn't load your GitHub repositories." onRetry={load} />;
  }
  if (!connected) {
    return (
      <p className="text-xs text-muted-foreground py-2">
        Connect GitHub in <span className="font-medium text-foreground">Account → Integrations</span> to pick a repository, or paste a Git URL below.
      </p>
    );
  }
  if (repos.length === 0) {
    return <p className="text-xs text-muted-foreground py-2">No repositories found on your connected GitHub account(s).</p>;
  }

  return (
    <div className="space-y-2" data-github-repo-picker>
      <div className="flex flex-wrap items-center gap-1.5">
        <Input
          value={filter}
          onChange={(e) => setFilter(e.target.value)}
          placeholder="Filter GitHub repositories…"
          className="h-8 text-xs flex-1 min-w-[140px]"
          aria-label="Filter GitHub repositories"
        />
        {accounts.length > 1 && (
          <select
            value={selectedCredKey}
            onChange={(e) => setSelectedCredKey(e.target.value)}
            aria-label="GitHub account filter"
            className="h-8 rounded-md border bg-background px-2 text-xs max-w-[200px]"
          >
            <option value="all">All connections ({accounts.length})</option>
            {accounts.map((a) => (
              <option key={credKeyOf(a)} value={credKeyOf(a)}>
                {formatAccountDisplay(a)}
              </option>
            ))}
          </select>
        )}
      </div>

      <div className="max-h-44 overflow-y-auto space-y-0.5 rounded-md border bg-background/60 p-1">
        {rows.length === 0 ? (
          <p className="text-xs text-muted-foreground px-2 py-3 text-center">No matching repositories.</p>
        ) : (
          rows.map(({ repo, cred, rowKey }) => {
            const isSelected = Boolean(selectedUrl && selectedUrl === repo.cloneUrl);
            return (
              <button
                key={rowKey}
                type="button"
                disabled={disabled}
                onClick={() =>
                  onSelect({
                    repoUrl: repo.cloneUrl,
                    name: repo.name,
                    fullName: repo.fullName,
                    defaultBranch: repo.defaultBranch || 'main',
                    provider: 'github',
                    githubLabel: cred.label,
                    githubCredentialId: cred.id,
                    githubUserId: cred.githubUserId,
                    githubUsername: cred.username,
                    githubRepoId: repo.githubRepoId ?? null,
                    githubRepoOwnerId: repo.githubRepoOwnerId ?? null,
                  })
                }
                className={cn(
                  'w-full text-left rounded-md px-2.5 py-1.5 text-xs flex items-center gap-2 transition-colors disabled:opacity-40',
                  isSelected ? 'bg-active text-ink font-medium' : 'hover:bg-muted',
                )}
              >
                <Github className="size-3.5 text-muted-foreground flex-shrink-0" />
                <span className="font-mono truncate flex-1">{repo.fullName}</span>
                {accounts.length > 1 && (
                  <span
                    className="text-[10px] text-muted-foreground bg-muted/70 rounded px-1.5 py-0.5 truncate max-w-[120px] flex-shrink-0"
                    title={formatAccountDisplay(cred)}
                  >
                    {cred.username ? `@${cred.username}` : cred.label}
                  </span>
                )}
                {repo.private && (
                  <span className="text-[10px] text-muted-foreground border border-border rounded px-1 flex-shrink-0">
                    private
                  </span>
                )}
                {isSelected && <Check className="size-3.5 text-ink flex-shrink-0" />}
              </button>
            );
          })
        )}
      </div>
      {totalMatching > 50 && (
        <p className="text-[11px] text-muted-foreground px-1">
          Showing 50 of {totalMatching} — type to filter
        </p>
      )}
    </div>
  );
}

export default GitHubRepoSourcePicker;

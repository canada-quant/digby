import { describe, it, expect, vi } from 'vitest';
import { renderToStaticMarkup } from 'react-dom/server';
import { createElement } from 'react';

vi.mock('@/lib/api-client', () => ({
  default: {
    get: vi.fn(async () => ({ data: {} })),
    post: vi.fn(async () => ({ data: {} })),
    interceptors: { request: { use: vi.fn() }, response: { use: vi.fn() } },
  },
}));
vi.mock('sonner', () => ({ toast: { success: vi.fn(), error: vi.fn() } }));

import { DeployCardView, type DeployCardViewProps } from './FrameworkTab';
import type { UpstreamSyncStatus } from '@/lib/api/digby';

function baseUpstream(over: Partial<UpstreamSyncStatus> = {}): UpstreamSyncStatus {
  return {
    targets: {
      upstreamRepo: 'canada-quant/digby',
      upstreamBranch: 'main',
      forkRepo: 'operator/digby-fork',
      forkBranch: 'main',
      isFork: true,
      blockedReason: null,
    },
    comparison: {
      checkedAt: '2026-12-07T18:00:00.000Z',
      upstreamHeadSha: '9b692b1a00000000',
      forkHeadSha: 'd781539800000000',
      mergeBaseSha: '80e14d7e00000000',
      commitsAhead: 4,
      commitsBehind: null,
      truncated: false,
      aheadCommits: [
        { sha: '9b692b1a00000000', shortSha: '9b692b1a', message: 'feat(selfhost): Wave 4', date: null, author: null },
        { sha: 'b8f9d56000000000', shortSha: 'b8f9d560', message: 'feat(selfhost): Wave 3', date: null, author: null },
      ],
      latestRelease: {
        tagName: 'v1.1.0',
        name: 'Digby 1.1.0',
        publishedAt: '2026-11-24T21:38:18Z',
        htmlUrl: 'https://github.com/canada-quant/digby/releases/tag/v1.1.0',
      },
      impact: {
        totalFiles: 12,
        configFiles: ['selfhost.env.example'],
        composeFiles: ['docker-compose.selfhost.yml'],
        migrationFiles: [],
        deployScriptFiles: [],
        dependencyFiles: [],
        impactAreas: ['env-config', 'compose'],
        riskLevel: 'high',
      },
      error: null,
    },
    sync: {
      phase: 'idle',
      phaseLabel: 'No smart sync started yet',
      sessionStatus: null,
      latestRunStatus: null,
      record: null,
    },
    canSmartSync: true,
    smartSyncUnavailableReason: null,
    frameworkProjectId: 'proj-fw',
    deployEnabled: true,
    deployDefaultMode: 'fork',
    runningRevision: 'd7815398c486561add7b8fc56a358d3f4278796d',
    ...over,
  };
}

function renderCard(over: Partial<DeployCardViewProps> = {}): string {
  const props: DeployCardViewProps = {
    deployState: {
      enabled: true,
      pending: false,
      status: null,
      running: { revision: 'd7815398c486561add7b8fc56a358d3f4278796d', mode: 'fork' },
    },
    upstream: baseUpstream(),
    upstreamLoading: false,
    busyDeploy: false,
    busySmartSync: false,
    busyMerge: false,
    confirmingDeploy: false,
    confirmingMerge: false,
    autoMerge: false,
    message: null,
    onSetConfirmingDeploy: () => {},
    onSetConfirmingMerge: () => {},
    onSetAutoMerge: () => {},
    onDeployNow: () => {},
    onRefreshUpstream: () => {},
    onSmartSync: () => {},
    onMergeAndDeploy: () => {},
    onOpenChat: () => {},
    ...over,
  };
  return renderToStaticMarkup(createElement(DeployCardView, props));
}

describe('DeployCardView — Smart Upstream Sync & fork-aware Deployment card', () => {
  it('renders fork-mode copy, running build revision, upstream updates, and config impact chips', () => {
    const html = renderCard();
    expect(html).toContain('fork mode');
    expect(html).toContain('d7815398');
    expect(html).toContain('fork build');
    expect(html).toContain('canada-quant/digby@main');
    expect(html).toContain('v1.1.0');
    expect(html).toContain('4 updates available');
    expect(html).toContain('.env config');
    expect(html).toContain('docker-compose');
    expect(html).toContain('feat(selfhost): Wave 4');
    expect(html).toContain('Smart sync upstream');
    expect(html).toContain('Deploy now');
  });

  it('switches button label to "Smart sync &amp; deploy" when autoMerge is enabled', () => {
    const html = renderCard({ autoMerge: true });
    expect(html).toContain('Smart sync &amp; deploy');
  });

  it('renders published-image pull copy when not in fork mode', () => {
    const html = renderCard({
      deployState: {
        enabled: true,
        pending: false,
        status: null,
        running: { revision: 'd7815398', mode: 'pull' },
      },
      upstream: baseUpstream({
        targets: {
          upstreamRepo: 'canada-quant/digby',
          upstreamBranch: 'main',
          forkRepo: 'canada-quant/digby',
          forkBranch: 'main',
          isFork: false,
          blockedReason: null,
        },
        canSmartSync: false,
        smartSyncUnavailableReason: 'This instance tracks canada-quant/digby directly — use Deploy now.',
        deployDefaultMode: 'pull',
      }),
    });
    expect(html).toContain('published release');
    expect(html).toContain('Fork-only changes that are not merged and released upstream are');
    expect(html).not.toContain('data-testid="smart-sync-button"');
  });

  it('renders active syncing session state with Open sync session button', () => {
    const html = renderCard({
      upstream: baseUpstream({
        sync: {
          phase: 'syncing',
          phaseLabel: 'Model merging upstream & checking config compatibility…',
          sessionStatus: 'running',
          latestRunStatus: 'running',
          record: {
            id: 's1',
            startedAt: '2026-12-07T18:00:00Z',
            startedBy: 'admin@example.com',
            sessionId: 'chat-sync-1',
            sessionBranch: 'digby/session-chat-sync-1',
            upstreamRepo: 'canada-quant/digby',
            upstreamRef: 'main',
            upstreamHeadSha: '9b692b1a',
            forkRepo: 'operator/digby-fork',
            forkBranch: 'main',
            autoMerge: false,
            autoDeploy: true,
          },
        },
      }),
    });
    expect(html).toContain('Syncing with model…');
    expect(html).toContain('Open sync session');
    expect(html).toContain('Smart sync running…');
  });

  it('renders PR link and Merge &amp; deploy button when PR is open for review', () => {
    const html = renderCard({
      upstream: baseUpstream({
        sync: {
          phase: 'pr_open',
          phaseLabel: 'PR #60 ready for review & merge',
          sessionStatus: 'ready',
          latestRunStatus: 'completed',
          record: {
            id: 's1',
            startedAt: '2026-12-07T18:00:00Z',
            startedBy: 'admin@example.com',
            sessionId: 'chat-sync-1',
            sessionBranch: 'digby/session-chat-sync-1',
            upstreamRepo: 'canada-quant/digby',
            upstreamRef: 'main',
            upstreamHeadSha: '9b692b1a',
            forkRepo: 'operator/digby-fork',
            forkBranch: 'main',
            autoMerge: false,
            autoDeploy: true,
            prNumber: 60,
            prUrl: 'https://github.com/operator/digby-fork/pull/60',
            prHeadSha: 'deadbeef1234',
            prState: 'open',
          },
        },
      }),
    });
    expect(html).toContain('PR ready');
    expect(html).toContain('PR #60');
    expect(html).toContain('Merge &amp; deploy');
  });

  it('renders confirmation prompt for exact-head Merge &amp; deploy', () => {
    const html = renderCard({
      confirmingMerge: true,
      upstream: baseUpstream({
        sync: {
          phase: 'pr_open',
          phaseLabel: 'PR #60 ready for review & merge',
          sessionStatus: 'ready',
          latestRunStatus: 'completed',
          record: {
            id: 's1',
            startedAt: '2026-12-07T18:00:00Z',
            startedBy: 'admin@example.com',
            sessionId: 'chat-sync-1',
            sessionBranch: 'digby/session-chat-sync-1',
            upstreamRepo: 'canada-quant/digby',
            upstreamRef: 'main',
            upstreamHeadSha: '9b692b1a',
            forkRepo: 'operator/digby-fork',
            forkBranch: 'main',
            autoMerge: false,
            autoDeploy: true,
            prNumber: 60,
            prUrl: 'https://github.com/operator/digby-fork/pull/60',
            prHeadSha: 'deadbeef1234',
            prState: 'open',
          },
        },
      }),
    });
    expect(html).toContain('Squash-merge PR #60');
    expect(html).toContain('Yes, merge &amp; deploy');
  });

  it('reconciles a stale Last deploy line when a newer build was deployed externally', () => {
    const html = renderCard({
      deployState: {
        enabled: true,
        pending: false,
        status: {
          at: '2026-12-10T12:22:09.000Z',
          mode: 'fork',
          tag: 'keep',
          result: 'success',
          revision: '07ca904311111111',
        },
        running: { revision: 'a9f1612966bd393152782260ee25b3a22be7ab99', mode: 'fork' },
      },
    });
    expect(html).toContain('Running now:');
    expect(html).toContain('a9f16129');
    expect(html).toContain('Last in-app deploy:');
    expect(html).toContain('07ca9043');
    expect(html).toContain('newer build a9f16129 deployed externally');
  });

  it('offers a 1-click Provision Framework project button when the fork has no Framework project yet', () => {
    const html = renderCard({
      upstream: baseUpstream({
        canSmartSync: false,
        frameworkProjectId: null,
        smartSyncUnavailableReason: 'No Framework project found for this fork — provision the Framework project first.',
      }),
      onProvisionFrameworkProject: () => {},
    });
    expect(html).toContain('data-testid="deploy-provision-framework-button"');
    expect(html).toContain('Provision Framework project');
  });

  it('shows stock-image update, auto-update, and Deploy-button commands when running published images read-only', () => {
    const html = renderCard({
      deployState: {
        enabled: false,
        pending: false,
        status: null,
        running: { revision: '6368a021', mode: 'pull' },
      },
      upstream: baseUpstream({
        targets: {
          upstreamRepo: 'canada-quant/digby',
          upstreamBranch: 'main',
          forkRepo: null,
          forkBranch: 'main',
          isFork: false,
          blockedReason: null,
        },
        canSmartSync: false,
        smartSyncUnavailableReason: 'Set SELF_REPO (or GITHUB_REPO_SLUG) to your fork slug and provision the Framework project workspace to enable Smart Sync.',
        deployEnabled: false,
        deployDefaultMode: 'pull',
      }),
    });
    expect(html).toContain('data-testid="stock-update-guide"');
    expect(html).toContain('./update.sh');
    expect(html).toContain('./update.sh --enable-auto');
    expect(html).toContain('./update.sh --enable-deploy-button');
    expect(html).toContain('Running published images directly');
  });

  it('shows friendly Update to <tag> CTA and native macOS manager button when enabled in stock published mode', () => {
    const html = renderCard({
      deployState: {
        enabled: true,
        pending: false,
        status: null,
        running: { revision: '6368a021', mode: 'pull' },
      },
      upstream: baseUpstream({
        targets: {
          upstreamRepo: 'canada-quant/digby',
          upstreamBranch: 'main',
          forkRepo: null,
          forkBranch: 'main',
          isFork: false,
          blockedReason: null,
        },
        canSmartSync: false,
        smartSyncUnavailableReason: null,
        deployEnabled: true,
        deployDefaultMode: 'pull',
      }),
      canManageSelfHost: true,
      onOpenSelfHostManager: () => {},
    });
    expect(html).toContain('Update to v1.1.0');
    expect(html).toContain('Manage local server');
  });

  it('suppresses the top Deployed badge and marks prior sync historical when newer upstream updates exist', () => {
    const html = renderCard({
      upstream: baseUpstream({
        sync: {
          phase: 'deployed',
          phaseLabel: 'Deployed (2cba19f6)',
          sessionStatus: 'ready',
          latestRunStatus: 'completed',
          record: {
            id: 's-old',
            startedAt: '2026-12-26T19:50:00Z',
            startedBy: 'admin@example.com',
            sessionId: 'chat-old',
            sessionBranch: 'digby/session-chat-old',
            upstreamRepo: 'canada-quant/digby',
            upstreamRef: 'main',
            upstreamHeadSha: 'c40fa0e2',
            forkRepo: 'operator/digby-fork',
            forkBranch: 'main',
            autoMerge: true,
            autoDeploy: true,
            prNumber: 146,
            prUrl: 'https://github.com/operator/digby-fork/pull/146',
            prState: 'merged',
            mergeCommitSha: '2cba19f6239b1700',
            deployTriggeredAt: '2026-12-26T22:05:00Z',
          },
        },
      }),
    });
    expect(html).toContain('Last sync: Deployed (2cba19f6)');
    expect(html).toContain('4 updates available');
    expect(html).not.toContain('>Deployed<');
  });

  it('renders an inline Open sync session action alongside the status message right after Smart Sync starts', () => {
    const html = renderCard({
      message: 'Smart upstream sync started — the coding model is merging upstream.',
      startedSyncSessionId: 'chat-new-sync',
    });
    expect(html).toContain('data-testid="deploy-action-message"');
    expect(html).toContain('Open sync session');
  });

  it('shows Up to date and omits @main when a published-image install is already on the latest release', () => {
    const html = renderCard({
      deployState: {
        enabled: true,
        pending: false,
        status: {
          at: '2026-12-28T23:57:08.000Z',
          mode: 'pull',
          tag: 'latest',
          result: 'success',
          revision: 'd7670e3c',
        },
        running: { revision: 'd7670e3c', mode: 'pull' },
      },
      upstream: baseUpstream({
        targets: {
          upstreamRepo: 'canada-quant/digby',
          upstreamBranch: 'main',
          forkRepo: null,
          forkBranch: 'main',
          isFork: false,
          blockedReason: null,
        },
        comparison: {
          ...baseUpstream().comparison,
          commitsAhead: 0,
          aheadCommits: [],
          latestRelease: {
            tagName: 'v1.3.11',
            name: 'Digby Self-Hosted 1.3.11',
            publishedAt: '2026-12-28T23:07:52Z',
            htmlUrl: 'https://github.com/canada-quant/digby/releases/tag/v1.3.11',
          },
        },
        canSmartSync: false,
        smartSyncUnavailableReason: null,
        deployDefaultMode: 'pull',
      }),
    });
    expect(html).toContain('Up to date');
    expect(html).toContain('v1.3.11');
    expect(html).not.toContain('canada-quant/digby@main');
    expect(html).not.toContain('Update to v1.3.11');
    expect(html).toContain('Update now');
  });
});

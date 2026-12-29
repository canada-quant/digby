/**
 * Verifies GitHub read-tool preflight validation (github_get_issue,
 * github_list_issues, github_list_prs, github_get_file_contents) names the
 * exact missing or invalid argument (owner vs repo) without echoing raw input,
 * preserves the "Tool <name> failed:" prefix, and exposes clear owner/repo
 * parameter descriptions in INTEGRATION_TOOL_SCHEMA.
 */
jest.mock('../../../utils/logger', () => ({
  __esModule: true,
  default: { info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() },
}));
jest.mock('../../../config/database', () => ({ __esModule: true, default: {} }));
jest.mock('../../../config/env', () => ({
  __esModule: true,
  env: { NODE_ENV: 'test', JWT_SECRET: 'x'.repeat(32), JWT_REFRESH_SECRET: 'y'.repeat(32) },
}));
jest.mock('../github/github-mcp', () => ({
  __esModule: true,
  isGitHubMcpConfigured: jest.fn(() => true),
  getIssue: jest.fn(async () => '[GitHub Issue #42]'),
  listIssues: jest.fn(async () => '[GitHub Issues]'),
  listPullRequests: jest.fn(async () => '[GitHub PRs]'),
  getFileContents: jest.fn(async () => '[GitHub File]'),
  searchCode: jest.fn(async () => '[GitHub Code]'),
}));

import { executeIntegrationTool } from './coding-integrations';
import { INTEGRATION_TOOL_SCHEMA } from './integration-tool-schema';

const U = 'user-preflight-test';

describe('GitHub read-tool owner/repo preflight validation & schemas', () => {
  beforeEach(() => {
    jest.clearAllMocks();
  });

  it('names missing repo when owner is valid (prevents repeated argument-omission streaks)', async () => {
    const gh = jest.requireMock('../github/github-mcp');
    const out = await executeIntegrationTool(U, 'github_get_issue', { owner: 'example-org', number: 42 });
    expect(out).toMatch(/^Tool github_get_issue failed:/);
    expect(out).toContain('repo is required');
    expect(out).toContain('WITHOUT the owner prefix');
    expect(out).not.toContain('owner is required');
    expect(gh.getIssue).not.toHaveBeenCalled();
  });

  it('names missing owner when repo is valid', async () => {
    const gh = jest.requireMock('../github/github-mcp');
    const out = await executeIntegrationTool(U, 'github_list_prs', { repo: 'demo-app' });
    expect(out).toMatch(/^Tool github_list_prs failed:/);
    expect(out).toContain('owner is required');
    expect(out).not.toContain('repo is required');
    expect(gh.listPullRequests).not.toHaveBeenCalled();
  });

  it('rejects owner/repo slash slugs and path-traversal dots without echoing raw hostile input', async () => {
    const gh = jest.requireMock('../github/github-mcp');
    const hostile = 'acme/evil-injected-token-value';
    const out = await executeIntegrationTool(U, 'github_list_issues', { owner: '..', repo: hostile });
    expect(out).toMatch(/^Tool github_list_issues failed:/);
    expect(out).toContain('owner must be a valid GitHub owner name');
    expect(out).toContain('repo must be a valid GitHub repository name');
    expect(out).not.toContain(hostile);
    expect(gh.listIssues).not.toHaveBeenCalled();
  });

  it('validates positive integer number on github_get_issue', async () => {
    const gh = jest.requireMock('../github/github-mcp');
    const out = await executeIntegrationTool(U, 'github_get_issue', { owner: 'acme', repo: 'app', number: 0 });
    expect(out).toMatch(/^Tool github_get_issue failed:/);
    expect(out).toContain('positive integer');
    expect(gh.getIssue).not.toHaveBeenCalled();
  });

  it('carries owner & repo parameter descriptions on all 4 GitHub read tools', () => {
    for (const toolName of ['github_get_file_contents', 'github_list_issues', 'github_get_issue', 'github_list_prs']) {
      const schema = INTEGRATION_TOOL_SCHEMA.find((t: any) => t.function?.name === toolName) as any;
      expect(schema).toBeDefined();
      expect(schema.function.parameters.properties.owner.description).toContain('GitHub owner');
      expect(schema.function.parameters.properties.repo.description).toContain('WITHOUT the owner prefix');
    }
  });
});

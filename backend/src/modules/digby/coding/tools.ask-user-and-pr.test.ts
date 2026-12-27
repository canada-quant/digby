/**
 * Tests for structured batched `ask_user` tool dispatch and idempotent
 * `createPullRequestWithHeadCheck` HTTP 422 existing-open-PR reuse.
 */

const mockPost = jest.fn();
const mockGet = jest.fn();

jest.mock('../../../config/env', () => ({
  __esModule: true,
  env: { NODE_ENV: 'test', LOG_LEVEL: 'error' },
  default: { NODE_ENV: 'test', LOG_LEVEL: 'error' },
}));

jest.mock('../../../utils/logger', () => ({
  __esModule: true,
  default: { info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() },
  logger: { info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() },
}));

jest.mock('../../../config/database', () => ({
  __esModule: true,
  default: {},
  prisma: {},
}));

jest.mock('axios', () => ({
  __esModule: true,
  default: {
    post: (...args: unknown[]) => mockPost(...args),
    get: (...args: unknown[]) => mockGet(...args),
  },
}));

jest.mock('../platform/loop-metrics.service', () => ({
  recordLoopMetric: jest.fn(),
  LOOP_METRIC_KINDS: { GUARD_STRIKE: 'guard_strike' },
}));

import { CODING_TOOL_SCHEMA, createPullRequestWithHeadCheck, executeCodingTool, type ToolContext } from './tools';

describe('tools.ts — ask_user structured batch & open_pull_request 422 idempotency', () => {
  beforeEach(() => {
    mockPost.mockReset();
    mockGet.mockReset();
  });

  it('ask_user schema stays within tool description budgets and exposes batched questions[]', () => {
    const tool = CODING_TOOL_SCHEMA.find((t) => t.function.name === 'ask_user');
    expect(tool).toBeDefined();
    expect(tool!.function.description.length).toBeLessThanOrEqual(800);
    const props = (tool!.function.parameters as { properties: Record<string, { description?: string }> }).properties;
    expect(props.questions).toBeDefined();
    expect(props.recommendedIndex).toBeDefined();
    for (const [k, v] of Object.entries(props)) {
      if (v.description) {
        expect(v.description.length).toBeLessThanOrEqual(400);
      }
      expect(k).toBeTruthy();
    }
  });

  it('executeCodingTool("ask_user") parses batched questions[] and forwards optionDetails + recommended + questions to ctx.askUser', async () => {
    const askUser = jest.fn(async () => 'Style: Editorial\nChannels: Print, Web');
    const ctx = {
      sessionId: 'sess-1',
      userId: 'user-1',
      worktree: '/tmp',
      permissionMode: 'auto',
      askUser,
    } as unknown as ToolContext;

    const out = await executeCodingTool(ctx, 'ask_user', {
      questions: [
        {
          id: 'style',
          header: 'Style',
          question: 'Which visual style?',
          options: [
            { label: 'Editorial', description: 'Clean Swiss typography' },
            { label: 'Playful', description: 'Bold illustrations' },
          ],
          recommendedIndex: 0,
        },
        {
          id: 'channels',
          header: 'Channels',
          question: 'Where will you publish?',
          options: ['Print', 'Web', 'Instagram'],
          multiSelect: true,
        },
      ],
    });

    expect(out).toBe('User answered: Style: Editorial\nChannels: Print, Web');
    expect(askUser).toHaveBeenCalledTimes(1);
    const [qText, qOptions, qOpts] = askUser.mock.calls[0] as unknown as [
      string,
      string[],
      {
        optionDetails?: Array<{ label: string; description?: string; recommended?: boolean }>;
        multiSelect?: boolean;
        questions?: Array<{
          id: string;
          header?: string;
          question: string;
          labels: string[];
          details: Array<{ label: string; description?: string; recommended?: boolean }>;
          multiSelect: boolean;
        }>;
      },
    ];
    expect(qText).toBe('Style: Which visual style? | Channels: Where will you publish?');
    // Multi-question batches keep top-level flat options empty so legacy 1-click surfaces cannot submit a partial answer.
    expect(qOptions).toEqual([]);
    expect(qOpts.questions).toHaveLength(2);
    expect(qOpts.questions?.[0]?.header).toBe('Style');
    expect(qOpts.questions?.[0]?.labels).toEqual(['Editorial (Recommended)', 'Playful']);
    expect(qOpts.questions?.[0]?.details?.[0]).toEqual({
      label: 'Editorial (Recommended)',
      description: 'Clean Swiss typography',
      recommended: true,
    });
    expect(qOpts.questions?.[1]?.multiSelect).toBe(true);
  });

  it('createPullRequestWithHeadCheck reuses an existing open PR idempotently on HTTP 422', async () => {
    mockPost.mockRejectedValueOnce({
      response: {
        status: 422,
        data: {
          message: 'Validation Failed',
          errors: [{ resource: 'PullRequest', code: 'custom', message: 'A pull request already exists for example-org:feat/idempotent.' }],
        },
      },
    });
    mockGet.mockResolvedValueOnce({
      status: 200,
      data: [
        {
          number: 77,
          state: 'open',
          html_url: 'https://github.com/example-org/sample-app/pull/77',
          head: { ref: 'feat/idempotent' },
          base: { ref: 'main' },
        },
      ],
    });

    const res = await createPullRequestWithHeadCheck({
      token: 'tok-test',
      owner: 'example-org',
      repo: 'sample-app',
      title: 'Test PR',
      body: 'Body',
      base: 'main',
      head: 'feat/idempotent',
    });

    expect(res).toEqual({
      ok: true,
      number: 77,
      url: 'https://github.com/example-org/sample-app/pull/77',
      reused: true,
    });
    expect(mockGet).toHaveBeenCalledWith(
      'https://api.github.com/repos/example-org/sample-app/pulls',
      expect.objectContaining({
        params: { state: 'open', head: 'example-org:feat/idempotent', base: 'main', per_page: 5 },
      }),
    );
  });

  it('createPullRequestWithHeadCheck still fails closed on unrelated 422 validation errors', async () => {
    mockPost.mockRejectedValueOnce({
      response: {
        status: 422,
        data: {
          message: 'Validation Failed',
          errors: [{ resource: 'PullRequest', code: 'invalid', message: 'No commits between main and feat/empty' }],
        },
      },
    });

    const res = await createPullRequestWithHeadCheck({
      token: 'tok-test',
      owner: 'example-org',
      repo: 'sample-app',
      title: 'Empty PR',
      body: 'Body',
      base: 'main',
      head: 'feat/empty',
    });

    expect(res.ok).toBe(false);
    expect(mockGet).not.toHaveBeenCalled();
  });
});

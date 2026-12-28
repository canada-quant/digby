/**
 * Wave 9B — Parallel Tool Safety, `ask_user` Foreground Budget Shift,
 * Parallel Read Timeout/Semaphore Safety, `batch_read_tools` Bounds,
 * `clearConfirmPending(chatId, expectedId)`, Parallel Subagent Handles,
 * and Multi-Image HTTP 413 Recovery without Vision Seat Latching.
 */
jest.mock('../../../utils/logger', () => ({
  __esModule: true,
  default: { info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() },
}));
jest.mock('../../../middleware/error-handler', () => ({
  __esModule: true,
  AppError: class AppError extends Error {
    constructor(
      public statusCode: number,
      public message: string,
      public isOperational = true,
    ) {
      super(message);
      Object.setPrototypeOf(this, AppError.prototype);
    }
  },
}));
jest.mock('../../../config/database', () => ({
  __esModule: true,
  default: { pendingChatMessage: { count: jest.fn(async () => 20), create: jest.fn() } },
}));
jest.mock('../../../config/env', () => ({
  __esModule: true,
  env: { NODE_ENV: 'test', JWT_SECRET: 'x'.repeat(32), JWT_REFRESH_SECRET: 'y'.repeat(32) },
}));
jest.mock('../../../config/redis', () => ({
  __esModule: true,
  default: { get: jest.fn(), set: jest.fn(), del: jest.fn() },
  redisSubscriber: { subscribe: jest.fn(), on: jest.fn() },
}));
jest.mock('../github/github-mcp', () => ({
  __esModule: true, isGitHubMcpConfigured: jest.fn(() => false), callGitHubMcpTool: jest.fn(),
}));
jest.mock('../google/google-mcp', () => ({
  __esModule: true, isGoogleMcpConfigured: jest.fn(() => false), callGoogleMcpTool: jest.fn(),
}));
jest.mock('../imessage/agent-link', () => ({
  agentBroker: { dispatch: jest.fn() },
}));

const mockRunModelTurn: jest.Mock = jest.fn();
jest.mock('./coding-model', () => {
  const actual = jest.requireActual('./coding-model');
  return {
    ...actual,
    runModelTurn: (...a: any[]) => mockRunModelTurn(...a),
    resolveProviderForRun: jest.fn(async (model: string) => ({
      model,
      label: model.includes(':') ? 'custom-vision (custom endpoint)' : 'Moonshot',
      url: model.includes(':') ? 'https://custom-vision.example/v1/chat/completions' : 'https://api.moonshot.ai/v1/chat/completions',
      apiKey: 'test-key',
      supportsVision: true,
      contextChars: 400_000,
      contextCharsSource: 'explicit',
    })),
    seatUnservableReason: jest.fn(async () => null),
  };
});

const mockExecuteCodingTool: jest.Mock = jest.fn();
jest.mock('./tools', () => {
  const actual = jest.requireActual('./tools');
  return { ...actual, executeCodingTool: (...a: any[]) => mockExecuteCodingTool(...a) };
});

const mockExecuteIntegrationTool: jest.Mock = jest.fn();
jest.mock('./coding-integrations', () => {
  const actual = jest.requireActual('./coding-integrations');
  return { ...actual, executeIntegrationTool: (...a: any[]) => mockExecuteIntegrationTool(...a) };
});

const mockAwaitApproval: jest.Mock = jest.fn();
jest.mock('./approval-registry', () => {
  const actual = jest.requireActual('./approval-registry');
  return { ...actual, awaitApproval: (...a: any[]) => mockAwaitApproval(...a) };
});

const mockAwaitAnswer: jest.Mock = jest.fn();
jest.mock('./question-registry', () => {
  const actual = jest.requireActual('./question-registry');
  return { ...actual, awaitAnswer: (...a: any[]) => mockAwaitAnswer(...a) };
});

const mockClearConfirmPending: jest.Mock = jest.fn(async () => {});
const mockPublishConfirmPending: jest.Mock = jest.fn(async () => {});
jest.mock('../confirm-pending', () => ({
  __esModule: true,
  publishConfirmPending: (...a: any[]) => mockPublishConfirmPending(...a),
  clearConfirmPending: (...a: any[]) => mockClearConfirmPending(...a),
}));

const mockRecordLoopMetric: jest.Mock = jest.fn();
jest.mock('../platform/loop-metrics.service', () => ({
  __esModule: true,
  recordLoopMetric: (...a: any[]) => mockRecordLoopMetric(...a),
  recordRunSpend: jest.fn(),
  noteSeatFallback: jest.fn(),
  LOOP_METRIC_KINDS: jest.requireActual('../platform/loop-metric-kinds').LOOP_METRIC_KINDS,
}));

jest.mock('../memory/context-store', () => ({
  __esModule: true,
  storeGet: jest.fn(async () => null),
  storePut: jest.fn(async () => {}),
}));
jest.mock('./run-journal.service', () => ({
  __esModule: true,
  getRecentJournalEntries: jest.fn(async () => []),
  formatJournalBlock: jest.fn(() => ''),
}));
jest.mock('./container.service', () => ({
  __esModule: true,
  ensureSessionContainer: jest.fn(async () => false),
  execInContainer: jest.fn(),
  isContainerMode: jest.fn(() => false),
}));
jest.mock('./session-credentials', () => ({
  __esModule: true,
  gatherSessionCredentialEnv: jest.fn(async () => ({})),
  credentialEnvNote: jest.fn(() => ''),
}));
jest.mock('./code-index.service', () => ({
  __esModule: true,
  kickCodeIndexSync: jest.fn(),
  buildCodeMatchesBlock: jest.fn(async () => ''),
}));
jest.mock('../github/token-manager', () => ({ __esModule: true, getValidToken: jest.fn(async () => null) }));
jest.mock('./datetime-context', () => ({
  __esModule: true,
  loadUserTimezone: jest.fn(async () => 'UTC'),
  buildCodingDateTimeBlock: jest.fn(() => ''),
  buildCodingClockNote: jest.fn(() => ''),
  buildChatWakeClockNote: jest.fn(() => ''),
}));
jest.mock('./coding-retrieval.service', () => ({
  __esModule: true,
  storeFindings: jest.fn(async () => 0),
  buildSessionMemoryInventory: jest.fn(async () => ''),
}));
jest.mock('./verify-state', () => ({ __esModule: true, recordVerify: jest.fn(async () => {}) }));
jest.mock('./reflection', () => ({
  __esModule: true,
  reflectionDisabled: jest.fn(() => false),
  REFLECTION_MAX_PER_RUN: 2,
  consultCrossCheckerOnStreak: jest.fn(async () => null),
  fileStreakInvestigation: jest.fn(async () => undefined),
}));

import * as fs from 'node:fs';
import * as path from 'node:path';
import { runCodingAgent, BATCH_PAUSED_SKIP_RESULT, type AgentRunInput } from './agent';
import { ToolCache } from '../tool-executor';
import type { AgentProfile } from './agent-profiles';
import { seatInvalidRequestLatch, __resetSeatInvalidRequestLatchesForTests } from './seat-invalid-request';
import { createAnswerFirstObserver } from '../chat-agent/owner-answer-first';
import {
  chatBudgetToolWaitLimit,
  chatBudgetModelBeatLimit,
  chatBudgetFirstByteDeadline,
} from '../chat-agent/foreground-budget';
import { OMITTED_IMAGE_PLACEHOLDER } from './compaction';
import { MAX_TOTAL_BYTES } from './chat-images';

const CHAT_PROFILE: AgentProfile = {
  kind: 'chat',
  maxSteps: 6,
  maxDelegations: 4,
  contextCharBudget: 1_000_000,
  runDeadlineMs: 480_000,
  workspaceTools: false,
  planReminders: false,
  memorySource: 'chat',
};

const CODING_PROFILE: AgentProfile = {
  kind: 'coding',
  maxSteps: 8,
  maxDelegations: 4,
  contextCharBudget: 1_000_000,
  runDeadlineMs: 480_000,
  workspaceTools: true,
  planReminders: false,
  memorySource: 'coding',
};

const FINAL = { content: 'All done.', reasoning: '', toolCalls: [], finishReason: 'stop' };

const makeInput = (over: Partial<AgentRunInput> = {}): AgentRunInput => ({
  worktree: '/tmp/wave9b-test',
  sessionId: 'sess-w9b',
  projectId: 'p1',
  userId: 'u1',
  permissionMode: 'auto',
  model: 'kimi-k3',
  projectName: 'test',
  branch: 'main',
  profile: CHAT_PROFILE,
  doctrineOverride: 'You are a test agent.',
  history: [],
  userMessage: 'Run Wave 9B tests.',
  emit: jest.fn(),
  ...over,
});

const toolMessagesOfTurn = (turnIdx: number) =>
  ((mockRunModelTurn.mock.calls[turnIdx]?.[1] ?? []) as any[]).filter((m: any) => m?.role === 'tool');

beforeEach(() => {
  jest.clearAllMocks();
  jest.restoreAllMocks();
  mockRunModelTurn.mockReset();
  mockExecuteCodingTool.mockReset();
  mockExecuteIntegrationTool.mockReset();
  mockAwaitApproval.mockReset();
  mockAwaitAnswer.mockReset();
  __resetSeatInvalidRequestLatchesForTests();
  delete process.env.PARALLEL_READ_TOOLS_DISABLED;
  delete process.env.WEB_PIPE_DEADLINE_DISABLED;
});

describe('Wave 9B Class 1.1 — batch pause after ask_user, user denial, or staged confirmation', () => {
  it('short-circuits remaining sibling tool calls after ask_user and pushes synthetic tool results for valid tool_call_id pairing', async () => {
    const executed: string[] = [];
    mockAwaitAnswer.mockResolvedValueOnce('Option B');
    mockExecuteCodingTool.mockImplementation(async (ctx: any, name: string, args: any) => {
      executed.push(name);
      if (name === 'ask_user') {
        const ans = await ctx.askUser(args.question, args.options);
        return `User answered: ${ans}`;
      }
      return `ran ${name}`;
    });

    mockRunModelTurn
      .mockResolvedValueOnce({
        content: '',
        reasoning: 'need clarification first',
        toolCalls: [
          { id: 'tc-ask', name: 'ask_user', arguments: JSON.stringify({ question: 'Which option?', options: ['A', 'B'] }) },
          { id: 'tc-sib1', name: 'search_memory', arguments: JSON.stringify({ query: 'foo' }) },
          { id: 'tc-sib2', name: 'web_pipe', arguments: JSON.stringify({ query: 'bar' }) },
        ],
        finishReason: 'tool_calls',
      })
      .mockResolvedValueOnce(FINAL);

    await runCodingAgent(makeInput());
    expect(executed).toEqual(['ask_user']);

    const turn2Tools = toolMessagesOfTurn(1);
    expect(turn2Tools).toEqual([
      { role: 'tool', tool_call_id: 'tc-ask', content: 'User answered: Option B' },
      { role: 'tool', tool_call_id: 'tc-sib1', content: BATCH_PAUSED_SKIP_RESULT },
      { role: 'tool', tool_call_id: 'tc-sib2', content: BATCH_PAUSED_SKIP_RESULT },
    ]);
  });

  it('short-circuits remaining siblings after user "deny" from requestApproval', async () => {
    const executed: string[] = [];
    mockAwaitApproval.mockResolvedValueOnce('deny');
    mockExecuteCodingTool.mockImplementation(async (ctx: any, name: string, args: any) => {
      executed.push(name);
      if (name === 'run_command') {
        const d = await ctx.requestApproval(name, args);
        return d === 'deny' ? `The user DENIED this ${name} action.` : 'ok';
      }
      return `ran ${name}`;
    });

    mockRunModelTurn
      .mockResolvedValueOnce({
        content: '',
        reasoning: 'run command then edit',
        toolCalls: [
          { id: 'tc-cmd', name: 'run_command', arguments: JSON.stringify({ command: 'rm -rf tmp' }) },
          { id: 'tc-edit', name: 'edit_file', arguments: JSON.stringify({ path: 'a.ts' }) },
        ],
        finishReason: 'tool_calls',
      })
      .mockResolvedValueOnce(FINAL);

    await runCodingAgent(makeInput({ profile: CODING_PROFILE, permissionMode: 'ask', userTurnAt: new Date() }));
    expect(executed).toEqual(['run_command']);

    const turn2Tools = toolMessagesOfTurn(1);
    expect(turn2Tools.map((m) => m.tool_call_id)).toEqual(['tc-cmd', 'tc-edit']);
    expect(turn2Tools[1].content).toBe(BATCH_PAUSED_SKIP_RESULT);
  });

  it('short-circuits remaining siblings after staged needsConfirmation: true', async () => {
    const executed: string[] = [];
    mockExecuteCodingTool.mockImplementation(async (_ctx: any, name: string) => {
      executed.push(name);
      if (name === 'send_chat_message') {
        return JSON.stringify({ ok: false, needsConfirmation: true, confirmationId: 'conf-1' });
      }
      return `ran ${name}`;
    });

    mockRunModelTurn
      .mockResolvedValueOnce({
        content: '',
        reasoning: 'send then query',
        toolCalls: [
          { id: 'tc-stage', name: 'send_chat_message', arguments: JSON.stringify({ chatId: 'c1', message: 'hi' }) },
          { id: 'tc-after', name: 'search_memory', arguments: JSON.stringify({ query: 'after' }) },
        ],
        finishReason: 'tool_calls',
      })
      .mockResolvedValueOnce(FINAL);

    await runCodingAgent(makeInput({ userMessage: 'Send hi to chat c1 then check memory.' }));
    expect(executed).toEqual(['send_chat_message']);

    const turn2Tools = toolMessagesOfTurn(1);
    expect(turn2Tools.map((m) => m.tool_call_id)).toEqual(['tc-stage', 'tc-after']);
    expect(turn2Tools[1].content).toBe(BATCH_PAUSED_SKIP_RESULT);
  });
});

describe('Wave 9B Class 1.2 — onHumanWaitMs, foreground clock shift, and per-call ctx.webPipeDeadlineMs', () => {
  it('invokes onHumanWaitMs on ask_user & requestApproval and recomputes ctx.webPipeDeadlineMs after blocking barriers', async () => {
    let humanWaitOffsetMs = 0;
    const baseStart = Date.now();
    const seenDeadlines: Array<number | undefined> = [];

    mockAwaitApproval.mockImplementationOnce(async () => {
      await new Promise((r) => setTimeout(r, 40));
      return 'allow';
    });
    mockExecuteCodingTool.mockImplementation(async (ctx: any, name: string, args: any) => {
      if (name === 'run_command') {
        await ctx.requestApproval(name, args);
        return 'ok';
      }
      if (name === 'web_pipe') {
        seenDeadlines.push(ctx.webPipeDeadlineMs);
        return 'web digest';
      }
      return 'ok';
    });

    mockRunModelTurn
      .mockResolvedValueOnce({
        content: '',
        reasoning: 'approve then web_pipe',
        toolCalls: [
          { id: 'tc-1', name: 'run_command', arguments: JSON.stringify({ command: 'echo ok' }) },
          { id: 'tc-2', name: 'web_pipe', arguments: JSON.stringify({ query: 'news' }) },
        ],
        finishReason: 'tool_calls',
      })
      .mockResolvedValueOnce(FINAL);

    await runCodingAgent(makeInput({
      profile: CODING_PROFILE,
      permissionMode: 'ask',
      userTurnAt: new Date(),
      onHumanWaitMs: (ms) => { humanWaitOffsetMs += ms; },
      toolWaitLimit: (tool) => chatBudgetToolWaitLimit({
        turnStartedAt: baseStart + humanWaitOffsetMs,
        lookupMs: 75_000,
      })(tool),
    }));

    expect(humanWaitOffsetMs).toBeGreaterThanOrEqual(30);
    expect(seenDeadlines).toHaveLength(1);
    // Recomputed deadline reflects the shifted humanWaitOffsetMs (later than pre-wait baseStart + 75_000 - margin)
    const preWaitDeadline = baseStart + 75_000 + 50 - 15_000;
    expect(seenDeadlines[0]!).toBeGreaterThanOrEqual(preWaitDeadline + 25);
  });

  it('excluding 80s human ask_user wait from foreground clocks prevents burning the 75s lookup window (and chat-agent.service.ts wires effectiveFgStart)', () => {
    let clock = 1_000_000;
    const fgBudgetStartedAt = clock;
    let humanWaitOffsetMs = 0;
    const effectiveFgStart = () => fgBudgetStartedAt + humanWaitOffsetMs;

    const fgObserver = createAnswerFirstObserver({
      act: true,
      turnStartedAt: fgBudgetStartedAt,
      deadlineMs: 75_000,
      now: () => clock - humanWaitOffsetMs,
    });
    const hook = fgObserver.hook();
    expect(hook()).toBeNull(); // poll 1 never splits

    // Human takes 80s to answer ask_user
    clock += 80_000;
    humanWaitOffsetMs += 80_000;

    // Effective elapsed is 0s (NOT 80s) -> observer does NOT split!
    expect(hook()).toBeNull();
    expect(fgObserver.split()).toBeNull();

    // All three budget helpers shift by +80s
    const waitLimit = chatBudgetToolWaitLimit({ turnStartedAt: effectiveFgStart(), lookupMs: 75_000 })('web_pipe');
    expect(waitLimit.cutAt).toBe(fgBudgetStartedAt + 80_000 + 75_000 + 50);
    const beatLimit = chatBudgetModelBeatLimit({ turnStartedAt: effectiveFgStart(), lookupMs: 75_000 });
    expect(beatLimit.cutAt).toBe(fgBudgetStartedAt + 80_000 + 75_000 + 50);
    const fbDeadline = chatBudgetFirstByteDeadline({ turnStartedAt: effectiveFgStart(), limitMs: 120_000 });
    expect(fbDeadline.deadlineAt).toBe(fgBudgetStartedAt + 80_000 + 120_000);

    // Source pin: chat-agent.service.ts wires humanWaitOffsetMs & onHumanWaitMs
    const chatAgentSrc = fs.readFileSync(path.join(__dirname, '../chat-agent/chat-agent.service.ts'), 'utf8');
    expect(chatAgentSrc).toContain('let humanWaitOffsetMs = 0;');
    expect(chatAgentSrc).toContain('humanWaitOffsetMs += ms;');
    expect(chatAgentSrc).toContain('onHumanWaitMs: (ms: number) => {');
  });
});

describe('Wave 9B Class 1.3 & 1.4 — parallel read abort/semaphore safety & batch_read_tools bounds', () => {
  it('parallel read segment clones ctx with per-call AbortSignal, honors concurrency=6 without starving queued reads, and releases slots idempotently on cancellation/timeout', async () => {
    const signals: AbortSignal[] = [];
    const seenOrder: string[] = [];
    let cancelled = false;
    mockExecuteCodingTool.mockImplementation(async (ctx: any, _name: string, args: any) => {
      if (ctx.signal) signals.push(ctx.signal);
      seenOrder.push(String(args.query));
      if (args.query === 'hang') {
        return new Promise<string>(() => { /* never resolves */ });
      }
      return `ok:${args.query}`;
    });

    mockRunModelTurn
      .mockResolvedValueOnce({
        content: '',
        reasoning: 'parallel reads',
        toolCalls: [
          { id: 'r1', name: 'search_memory', arguments: JSON.stringify({ query: 'fast-1' }) },
          { id: 'r2', name: 'search_memory', arguments: JSON.stringify({ query: 'fast-2' }) },
          { id: 'r3', name: 'search_memory', arguments: JSON.stringify({ query: 'fast-3' }) },
          { id: 'r4', name: 'search_memory', arguments: JSON.stringify({ query: 'fast-4' }) },
          { id: 'r5', name: 'search_memory', arguments: JSON.stringify({ query: 'fast-5' }) },
          { id: 'r6', name: 'search_memory', arguments: JSON.stringify({ query: 'hang' }) },
          { id: 'r7', name: 'search_memory', arguments: JSON.stringify({ query: 'queued-7' }) },
          { id: 'r8', name: 'search_memory', arguments: JSON.stringify({ query: 'queued-8' }) },
        ],
        finishReason: 'tool_calls',
      })
      .mockResolvedValueOnce(FINAL);

    setTimeout(() => { cancelled = true; }, 60);
    await runCodingAgent(makeInput({ isCancelled: () => cancelled }));
    // Every prestarted read (including queued-7 & queued-8 unblocked after fast slots released) got its own AbortSignal
    expect(seenOrder).toContain('queued-7');
    expect(seenOrder).toContain('queued-8');
    expect(signals.length).toBeGreaterThanOrEqual(8);
    expect(new Set(signals).size).toBe(signals.length);
    // Source pin: parallel read hard timeout subtracts elapsed time since entry.startedAt and calls preEntry.abort()
    const agentSrc = fs.readFileSync(path.join(__dirname, 'agent.ts'), 'utf8');
    expect(agentSrc).toContain('Math.max(1, TOOL_HARD_TIMEOUT_MS - (Date.now() - preEntry.startedAt))');
    expect(agentSrc).toContain('preEntry?.abort();');
  });

  it('runProgrammaticToolBatch paired with raceToolWait respects toolWaitLimit so one slow read returns {ok:false} without harming siblings', async () => {
    const { runProgrammaticToolBatch } = await import('./programmatic-tool-batch');
    const { raceToolWait } = await import('./tool-wait-bound');
    const cutAt = Date.now() + 80;
    const raw = await runProgrammaticToolBatch(
      {
        calls: [
          { id: 'fast', tool: 'search_memory', args: { query: 'quick' } },
          { id: 'slow', tool: 'web_pipe', args: { query: 'slow-web' } },
        ],
      },
      {
        dispatch: async (name, args) => {
          const work = args.query === 'slow-web'
            ? new Promise<string>(() => { /* hangs past toolWaitLimit */ })
            : Promise.resolve(`fast-result:${name}:${args.query}`);
          const waited = await raceToolWait(work, { cutAt });
          if (waited.kind === 'time_limit') {
            throw new Error(`[TIME LIMIT — not a tool error] "${name}" cut (started=true)`);
          }
          if (waited.kind === 'cancelled') throw new Error('Run cancelled.');
          return waited.result;
        },
      },
    );

    const env = JSON.parse(raw);
    expect(env.ok).toBe(true);
    expect(env.succeeded).toBe(1);
    expect(env.failed).toBe(1);
    expect(env.results.find((r: any) => r.id === 'fast')).toMatchObject({ ok: true, result: 'fast-result:search_memory:quick' });
    expect(env.results.find((r: any) => r.id === 'slow')).toMatchObject({
      ok: false,
      error: expect.stringContaining('[TIME LIMIT'),
    });
  });
});

describe('Wave 9B Class 2.4 — clearConfirmPending expectedId & delegate_parallel worker handles', () => {
  it('passes approvalId and questionId as expectedId to clearConfirmPending so Worker A never wipes Worker B', async () => {
    mockAwaitApproval.mockResolvedValueOnce('allow');
    mockAwaitAnswer.mockResolvedValueOnce('yes');
    mockExecuteCodingTool.mockImplementation(async (ctx: any, name: string, args: any) => {
      if (name === 'run_command') {
        await ctx.requestApproval(name, args);
        return 'ran';
      }
      if (name === 'ask_user') {
        await ctx.askUser(args.question, []);
        return 'User answered: yes';
      }
      return 'ok';
    });

    mockRunModelTurn
      .mockResolvedValueOnce({
        content: '',
        reasoning: 'approve first',
        toolCalls: [{ id: 'tc-a', name: 'run_command', arguments: JSON.stringify({ command: 'ls' }) }],
        finishReason: 'tool_calls',
      })
      .mockResolvedValueOnce({
        content: '',
        reasoning: 'ask second',
        toolCalls: [{ id: 'tc-q', name: 'ask_user', arguments: JSON.stringify({ question: 'Continue?' }) }],
        finishReason: 'tool_calls',
      })
      .mockResolvedValueOnce(FINAL);

    await runCodingAgent(makeInput({ profile: CODING_PROFILE, permissionMode: 'ask', userTurnAt: new Date() }));

    expect(mockPublishConfirmPending).toHaveBeenCalledTimes(2);
    const approvalPublishedId = mockPublishConfirmPending.mock.calls[0][1].id;
    const questionPublishedId = mockPublishConfirmPending.mock.calls[1][1].id;
    expect(mockClearConfirmPending).toHaveBeenNthCalledWith(1, 'sess-w9b', approvalPublishedId);
    expect(mockClearConfirmPending).toHaveBeenNthCalledWith(2, 'sess-w9b', questionPublishedId);
  });

  it('delegate_parallel attaches distinct worker handles to concurrent subagent:text deltas', async () => {
    const subTextEvents: Array<{ delta: string; handle?: string }> = [];
    let modelCalls = 0;
    mockRunModelTurn.mockImplementation(async (_provider: any, _msgs: any, _tools: any, callbacks: any) => {
      modelCalls += 1;
      if (modelCalls === 1) {
        return {
          content: '',
          reasoning: 'spawn 2 parallel workers',
          toolCalls: [
            {
              id: 'tc-par',
              name: 'delegate_parallel',
              arguments: JSON.stringify({
                tasks: [
                  { role: 'explorer', title: 'Worker One', task: 'Inspect A' },
                  { role: 'explorer', title: 'Worker Two', task: 'Inspect B' },
                ],
              }),
            },
          ],
          finishReason: 'tool_calls',
        };
      }
      if (modelCalls === 2 || modelCalls === 3) {
        const tag = modelCalls === 2 ? 'one' : 'two';
        callbacks?.onContent?.(`chunk-${tag}`);
        return { content: `chunk-${tag}`, reasoning: '', toolCalls: [], finishReason: 'stop' };
      }
      return FINAL;
    });

    await runCodingAgent(makeInput({
      profile: CODING_PROFILE,
      emit: (ev: string, data: any) => {
        if (ev === 'subagent:text') subTextEvents.push(data);
      },
    }));

    expect(subTextEvents).toHaveLength(2);
    expect(subTextEvents[0].handle).toBeTruthy();
    expect(subTextEvents[1].handle).toBeTruthy();
    expect(subTextEvents[0].handle).not.toBe(subTextEvents[1].handle);
  });
});

describe('Wave 9B Class 3.1 — image-bearing HTTP 413 downgrades oldest images & NEVER latches vision seat', () => {
  it('on HTTP 413 with multi-turn images on a custom vision seat, downgrades oldest image, retries same seat, succeeds, and leaves seat unlatched', async () => {
    const seatSpec = 'custom:vision-pro';
    const oldImg = `data:image/png;base64,${'A'.repeat(4_000)}`;
    const newImg = `data:image/png;base64,${'B'.repeat(4_000)}`;

    let attempt = 0;
    mockRunModelTurn.mockImplementation(async (_provider: any, msgs: any[]) => {
      attempt += 1;
      if (attempt === 1) {
        return {
          content: '',
          reasoning: '',
          toolCalls: [],
          finishReason: 'error',
          errorStatus: 413,
          errorMessage: 'Request failed with status code 413',
          providerError: 'Payload Too Large',
        };
      }
      // On retry: oldest turn's image_url was replaced with placeholder, latest turn's image survived!
      const imageUrls = msgs.flatMap((m) =>
        Array.isArray(m.content)
          ? m.content.filter((p: any) => p?.type === 'image_url').map((p: any) => p.image_url.url)
          : [],
      );
      const placeholders = msgs.flatMap((m) =>
        Array.isArray(m.content)
          ? m.content.filter((p: any) => p?.type === 'text' && p.text === OMITTED_IMAGE_PLACEHOLDER)
          : [],
      );
      expect(placeholders.length).toBeGreaterThanOrEqual(1);
      expect(imageUrls).toEqual([newImg]);
      return FINAL;
    });

    const r = await runCodingAgent(makeInput({
      model: seatSpec,
      history: [
        { role: 'user', content: [{ type: 'text', text: 'first photo' }, { type: 'image_url', image_url: { url: oldImg } }] },
        { role: 'assistant', content: 'saw first photo' },
      ],
      userImages: [{ mediaType: 'image/png', data: 'B'.repeat(4_000), name: 'latest.png' }],
      userMessage: 'now look at latest photo',
    }));

    expect(r.finalText).toBe(FINAL.content);
    expect(attempt).toBe(2);
    // Healthy vision seat must NEVER be latched for 30 minutes on an image-bearing HTTP 413!
    expect(seatInvalidRequestLatch(seatSpec)).toBeNull();
  });

  it('caps roundVisionFeed cumulative bytes per turn at MAX_TOTAL_BYTES', async () => {
    const bigB64 = 'A'.repeat(Math.ceil((7 * 1024 * 1024 * 4) / 3 / 4) * 4); // ~7 MB decoded each -> 2 images = 14 MB > 12 MB
    jest.spyOn(ToolCache.prototype, 'takeAttachedImages').mockReturnValueOnce([
      { mediaType: 'image/png', data: bigB64, name: 'a.png', source: 'fetched', vision: true } as any,
      { mediaType: 'image/png', data: bigB64, name: 'b.png', source: 'fetched', vision: true } as any,
    ]);
    mockExecuteCodingTool.mockResolvedValueOnce('fetched');

    let turn2Msgs: any[] = [];
    mockRunModelTurn
      .mockResolvedValueOnce({
        content: '',
        reasoning: 'inspect image',
        toolCalls: [{ id: 'tc-img', name: 'search_memory', arguments: JSON.stringify({ query: 'img' }) }],
        finishReason: 'tool_calls',
      })
      .mockImplementationOnce(async (_p: any, msgs: any[]) => {
        turn2Msgs = msgs;
        return FINAL;
      });

    await runCodingAgent(makeInput());
    const visionMsg = turn2Msgs.find((m) => m.role === 'user' && Array.isArray(m.content) && m.content.some((p: any) => p?.type === 'image_url'));
    expect(visionMsg).toBeDefined();
    const imgParts = visionMsg.content.filter((p: any) => p?.type === 'image_url');
    expect(imgParts).toHaveLength(1); // 2nd 7 MB image omitted to respect MAX_TOTAL_BYTES (12 MB)
    expect(MAX_TOTAL_BYTES).toBe(12 * 1024 * 1024);
    expect(visionMsg.content[0].text).toContain('1 additional image(s) omitted');
  });
});

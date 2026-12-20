/**
 * Tests for `runChatPeer` (full-parity autonomous checker / Dig deeper peer loop),
 * peer tool offers (`codeInterpreterOffer`, `notesToolsOffered`, `workFilesToolOffered`),
 * and the `beforeFinalize` deterministic synthesis gate in `coding/agent.ts`.
 */
jest.mock('../../../utils/logger', () => ({
  __esModule: true,
  default: { info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() },
}));
jest.mock('../../../middleware/error-handler', () => ({
  __esModule: true,
  AppError: class AppError extends Error {
    constructor(public statusCode: number, public message: string, public isOperational = true) {
      super(message);
    }
  },
}));
jest.mock('../../../config/database', () => ({
  __esModule: true,
  default: {
    user: { findUnique: jest.fn(async () => ({ isChild: false })) },
    workSyncSource: { count: jest.fn(async () => 1) },
    userMcpServer: { findMany: jest.fn(async () => []) },
    skill: { findMany: jest.fn(async () => []) },
  },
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
jest.mock('../../crossmodel/github/github-mcp', () => ({
  __esModule: true, isGitHubMcpConfigured: jest.fn(() => false), callGitHubMcpTool: jest.fn(),
}));
jest.mock('../../crossmodel/google/google-mcp', () => ({
  __esModule: true, isGoogleMcpConfigured: jest.fn(() => false), callGoogleMcpTool: jest.fn(),
}));
jest.mock('../../crossmodel/imessage/agent-link', () => ({
  agentBroker: { dispatch: jest.fn() },
}));
jest.mock('../platform/loop-metrics.service', () => ({
  __esModule: true,
  recordLoopMetric: jest.fn(),
  recordRunSpend: jest.fn(),
  noteSeatFallback: jest.fn(),
  LOOP_METRIC_KINDS: { GUARD_STRIKE: 'guard_strike' },
}));
jest.mock('../../crossmodel/memory/context-store', () => ({
  __esModule: true,
  storeGet: jest.fn(async () => null),
  storePut: jest.fn(async () => undefined),
}));
jest.mock('./run-journal.service', () => ({
  __esModule: true,
  loadRunJournal: jest.fn(async () => null),
  saveRunJournal: jest.fn(async () => undefined),
  appendRunJournalEntry: jest.fn(async () => undefined),
  journalForContext: jest.fn(() => ''),
  recordJournalEvent: jest.fn(async () => undefined),
}));
jest.mock('./chat-python-sandbox', () => ({
  ...jest.requireActual('./chat-python-sandbox'),
  chatPythonSandboxAvailable: jest.fn(async () => true),
}));
jest.mock('../../crossmodel/work-sync/work-sync-config', () => ({
  ...jest.requireActual('../../crossmodel/work-sync/work-sync-config'),
  workSyncAvailable: jest.fn(() => true),
}));

const mockRunModelTurn: jest.Mock = jest.fn();
jest.mock('./coding-model', () => {
  const actual = jest.requireActual('./coding-model');
  return {
    ...actual,
    resolveProviderForRun: jest.fn(async () => ({
      id: 'deepseek-flash',
      model: 'deepseek-flash',
      provider: 'deepseek',
      baseUrl: 'https://api.deepseek.com/v1',
      apiKey: 'test-key',
      contextChars: 256_000,
    })),
    runModelTurn: (...a: any[]) => mockRunModelTurn(...a),
  };
});

import { codeInterpreterOffer } from '../../crossmodel/code-interpreter';
import { notesToolsOffered } from '../../crossmodel/notes/note-tools';
import { workFilesToolOffered } from '../../crossmodel/work-sync/work-files-tool';
import { runChatPeer, runCodingAgent } from './agent';
import { chatProfile } from './agent-profiles';

beforeEach(() => {
  mockRunModelTurn.mockReset();
});

describe('peer tool offer gates (peerResearch flag)', () => {
  it('codeInterpreterOffer allows chat research peers while keeping coding workers blocked', async () => {
    expect(await codeInterpreterOffer({ userId: 'u1', sessionId: 'c1', role: 'cross_checker', peerResearch: false })).toEqual({ offered: false, reason: 'worker' });
    expect(await codeInterpreterOffer({ userId: 'u1', sessionId: 'c1', role: 'cross_checker', peerResearch: true })).toEqual({ offered: true });
    expect(await codeInterpreterOffer({ userId: null, sessionId: 'anon-1', role: 'cross_checker', peerResearch: true })).toEqual({ offered: false, reason: 'guest' });
  });

  it('notesToolsOffered allows chat research peers while keeping coding workers blocked', async () => {
    expect(await notesToolsOffered({ userId: 'u1', sessionId: 'c1', role: 'cross_checker', peerResearch: false })).toBe(false);
    expect(await notesToolsOffered({ userId: 'u1', sessionId: 'c1', role: 'cross_checker', peerResearch: true })).toBe(true);
    expect(await notesToolsOffered({ userId: null, sessionId: 'anon-1', role: 'cross_checker', peerResearch: true })).toBe(false);
  });

  it('workFilesToolOffered allows chat research peers while keeping coding workers blocked', async () => {
    expect(await workFilesToolOffered({ userId: 'u1', sessionId: 'c1', role: 'cross_checker', peerResearch: false })).toBe(false);
    expect(await workFilesToolOffered({ userId: 'u1', sessionId: 'c1', role: 'cross_checker', peerResearch: true })).toBe(true);
    expect(await workFilesToolOffered({ userId: null, sessionId: 'anon-1', role: 'cross_checker', peerResearch: true })).toBe(false);
  });
});

describe('runChatPeer — full read/compute/research tool parity & write isolation', () => {
  it('offers run_python, read-only notes, work files, and chat uploads while suppressing stale cross_checker subset prompt and blocking writes', async () => {
    let seenTools: string[] = [];
    let seenSystem = '';
    mockRunModelTurn.mockImplementationOnce(async (_provider: any, messages: any[], tools: any[]) => {
      seenTools = (tools ?? []).map((t: any) => t?.function?.name).filter(Boolean);
      seenSystem = String(messages?.find((m: any) => m.role === 'system')?.content ?? '');
      return { content: 'Peer research report complete.', toolCalls: [], usage: { inputTokens: 100, outputTokens: 20 } };
    });

    const res = await runChatPeer({
      worktree: '',
      sessionId: 'chat-peer-test-1',
      projectId: 'chat',
      userId: 'user-1',
      permissionMode: 'auto',
      model: 'deepseek-flash',
      projectName: 'chat',
      branch: 'chat',
      history: [],
      userMessage: 'Verify the quarterly numbers from my uploaded spreadsheet and notes.',
      profile: { ...chatProfile('thinking', false), maxSteps: 6 },
      doctrineOverride: 'You are Researcher 1 — full autonomous peer.',
      emit: jest.fn(),
    });

    expect(res.finalText).toContain('Peer research report complete.');
    expect(seenSystem).toContain('You are Researcher 1');
    // Must NOT inject cross_checker's stale reduced-subset prompt!
    expect(seenSystem).not.toMatch(/REDUCED SUBSET/i);

    // Must include full research / read / compute tools:
    for (const expected of ['run_python', 'list_notes', 'read_note', 'search_work_files', 'list_files', 'read_document', 'list_chat_uploads', 'read_chat_upload', 'search_memory']) {
      expect(seenTools).toContain(expected);
    }
    // Must exclude writes, user interaction, computer control, and media generation:
    for (const forbidden of ['create_note', 'edit_note', 'delete_note', 'ask_user', 'computer_task', 'generate_image', 'generate_video', 'create_document', 'update_document', 'delegate', 'consult_checkers']) {
      expect(seenTools).not.toContain(forbidden);
    }
  });
});

describe('beforeFinalize deterministic synthesis gate', () => {
  it('intercepts premature lead completion once, discards un-synthesized draft, injects teammate reports, and returns final synthesis', async () => {
    const calls: any[] = [];
    mockRunModelTurn
      .mockImplementationOnce(async (_provider: any, messages: any[]) => {
        calls.push((messages ?? []).map((m: any) => ({ role: m.role, content: typeof m.content === 'string' ? m.content : '[parts]' })));
        return { content: 'Premature solo draft before reading teammates.', toolCalls: [], usage: { inputTokens: 50, outputTokens: 15 } };
      })
      .mockImplementationOnce(async (_provider: any, messages: any[]) => {
        calls.push((messages ?? []).map((m: any) => ({ role: m.role, content: typeof m.content === 'string' ? m.content : '[parts]' })));
        return { content: 'Final synthesized Deeper findings incorporating Researcher 1 and Researcher 2.', toolCalls: [], usage: { inputTokens: 120, outputTokens: 30 } };
      });

    let gateCalls = 0;
    const res = await runCodingAgent({
      worktree: '',
      sessionId: 'chat-synth-test-1',
      projectId: 'chat',
      userId: 'user-1',
      permissionMode: 'auto',
      model: 'deepseek-flash',
      projectName: 'chat',
      branch: 'chat',
      history: [],
      userMessage: 'Deeply compare option A vs option B.',
      profile: { ...chatProfile('thinking', false), maxSteps: 4 },
      doctrineOverride: 'Synthesize team reports.',
      emit: jest.fn(),
      beforeFinalize: async () => {
        gateCalls += 1;
        return '[ALL INDEPENDENT RESEARCH TEAM REPORTS HAVE ARRIVED]\nResearcher 1 found X; Researcher 2 found Y.';
      },
    });

    expect(gateCalls).toBe(1);
    expect(mockRunModelTurn).toHaveBeenCalledTimes(2);
    expect(res.finalText).toBe('Final synthesized Deeper findings incorporating Researcher 1 and Researcher 2.');
    // Second model turn received the injected reports AND did not keep premature draft text as final!
    const secondMessages = JSON.stringify(calls[1]);
    expect(secondMessages).toContain('ALL INDEPENDENT RESEARCH TEAM REPORTS HAVE ARRIVED');
    expect(secondMessages).toContain('Researcher 1 found X');
  });

  it('finishes immediately without extra turn when beforeFinalize returns null (reports already collected)', async () => {
    mockRunModelTurn.mockImplementationOnce(async () => ({
      content: 'Already synthesized answer.',
      toolCalls: [],
      usage: { inputTokens: 50, outputTokens: 10 },
    }));

    let gateCalls = 0;
    const res = await runCodingAgent({
      worktree: '',
      sessionId: 'chat-synth-test-2',
      projectId: 'chat',
      userId: 'user-1',
      permissionMode: 'auto',
      model: 'deepseek-flash',
      projectName: 'chat',
      branch: 'chat',
      history: [],
      userMessage: 'Compare A vs B.',
      profile: { ...chatProfile('thinking', false), maxSteps: 4 },
      doctrineOverride: 'Synthesize.',
      emit: jest.fn(),
      beforeFinalize: async () => { gateCalls += 1; return null; },
    });

    expect(gateCalls).toBe(1);
    expect(mockRunModelTurn).toHaveBeenCalledTimes(1);
    expect(res.finalText).toBe('Already synthesized answer.');
  });
});

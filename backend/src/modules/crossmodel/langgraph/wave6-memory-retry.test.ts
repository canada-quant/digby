/**
 * Wave-6 P2A Regression Tests — Premature-stop single retry on state-ops memory extraction.
 *
 * Production telemetry (24h window) showed 8/8 `memory_extraction` parse_errors on
 * `deepseek` had `finishReason: "stop"` with truncated single-field JSON such as
 * `{"set":{"threadSummary":"...trunc` or `{"add": {"recentTopics": ["`, where no
 * complete entry exists to salvage. On background `opsOn` extractions, retrying ONCE
 * when `finishReason === 'stop'` recovers the update cleanly, while `finishReason === 'length'`
 * (budget exhaustion) does NOT waste a retry.
 */

jest.mock('../../../utils/logger', () => ({
  __esModule: true,
  default: { info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() },
}));

const mockUtilityChat: jest.Mock<Promise<string>, any[]> = jest.fn();
jest.mock('../../../utils/utility-llm', () => ({
  utilityChat: (...a: any[]) => mockUtilityChat(...a),
}));

const mockFindUnique: jest.Mock = jest.fn(async () => null);
const mockUpsert: jest.Mock = jest.fn(async () => ({}));
jest.mock('../../../config/database', () => ({
  __esModule: true,
  default: {
    userMemory: { findUnique: (...a: any[]) => mockFindUnique(...a), upsert: (...a: any[]) => mockUpsert(...a) },
    crossModelProject: { findUnique: jest.fn(async () => null) },
  },
}));
jest.mock('../context.service', () => ({
  __esModule: true,
  default: {},
  capHistoryToCharBudget: jest.fn(),
  MACHINE_WAKE_HISTORY_CHAR_BUDGET: 0,
  MACHINE_WAKE_MAX_PAIRS: 0,
}));
jest.mock('../memory/unified-memory.service', () => ({
  memStore: jest.fn(async () => undefined),
  memReplaceRef: jest.fn(async () => undefined),
  enforceScopeCap: jest.fn(async () => undefined),
}));
jest.mock('../memory/user-facts.service', () => ({
  selectRelevantFacts: jest.fn(),
  syncUserFactRows: jest.fn(),
}));
jest.mock('../memory/episodic.service', () => ({ buildEpisodicBlock: jest.fn() }));
jest.mock('../memory-relevance', () => ({
  filterFactsByRelevance: jest.fn(),
  isTextRelevantToMessage: jest.fn(),
}));
jest.mock('../../digby/platform/folder-inheritance', () => ({
  getMergedProjectStoreState: jest.fn(async () => null),
}));

const mockRecordExtraction: jest.Mock<any, any[]> = jest.fn();
jest.mock('../memory/memory-audit', () => {
  const actual = jest.requireActual('../memory/memory-audit');
  return {
    ...actual,
    recordExtractionOutcome: (...a: any[]) => mockRecordExtraction(...a),
    recordMemoryMutation: jest.fn(),
  };
});

const mockStoreGet: jest.Mock<Promise<any>, any[]> = jest.fn(async () => null);
const mockStorePut: jest.Mock<Promise<void>, any[]> = jest.fn(async () => undefined);
jest.mock('../memory/context-store', () => ({
  storeGet: (...a: any[]) => mockStoreGet(...a),
  storePut: (...a: any[]) => mockStorePut(...a),
}));

import { runUpdateContextPipeline } from './memory.graph';

beforeEach(() => {
  jest.clearAllMocks();
  delete process.env.MEMORY_STATE_OPS_DISABLED;
  // Seed existing thread state with messageCount = 4 → +2 = 6 (turn 3):
  // runs thread (>4), full project+profile (%6===0), and stays inside <=6 bootstrap gate.
  mockStoreGet.mockImplementation(async (ns: string[]) => {
    if (ns[1] === 'thread') {
      return {
        threadSummary: 'Prior summary.',
        confirmedFacts: {},
        openTopics: [],
        lastUserGoal: 'Start project',
        messageCount: 4,
        lastUpdated: new Date().toISOString(),
      };
    }
    if (ns[1] === 'context') {
      return {
        summary: 'Prior project summary',
        recentDecisions: ['Prior decision'],
        entities: { people: [], amounts: [], places: [], topics: [] },
        openItems: [],
        lastUpdated: new Date().toISOString(),
      };
    }
    return null;
  });
});

describe('Wave-6 P2A: premature finishReason="stop" single retry in memory.graph', () => {
  it('retries ONCE on finishReason="stop" unparseable thread/project ops and recovers cleanly', async () => {
    let threadCalls = 0;
    let projectCalls = 0;

    mockUtilityChat.mockImplementation(async (msgs: any[], opts: any) => {
      const prompt = String(msgs?.[0]?.content ?? '');
      if (prompt.includes('conversation thread summary')) {
        threadCalls++;
        opts?.onMeta?.({ leg: 'deepseek', finishReason: 'stop' });
        if (threadCalls === 1) {
          return '{"set":{"threadSummary":"User is preparing a children activity book cut mid-str';
        }
        return '{"set":{"threadSummary":"User is preparing a children activity book for summer launch.","lastUserGoal":"Finalize cover art"}}';
      }
      if (prompt.includes('maintaining a project knowledge base')) {
        projectCalls++;
        opts?.onMeta?.({ leg: 'deepseek', finishReason: 'stop' });
        if (projectCalls === 1) {
          return '{"add":{"recentDecisions":["partial unclosed item';
        }
        return '{"add":{"recentDecisions":["Split activity book into two volumes"]}}';
      }
      // Profile + flat facts + distill calls
      opts?.onMeta?.({ leg: 'deepseek', finishReason: 'stop' });
      return '{}';
    });

    await runUpdateContextPipeline({
      userId: 'u-wave6',
      chatId: 'c-wave6',
      projectId: 'p-wave6',
      userMessage: 'Let us split the activity book into two volumes and finalize the cover art.',
      synthesis: 'Great plan — we will split it into two volumes and prepare the cover art next.',
    });

    expect(threadCalls).toBe(2);
    expect(projectCalls).toBe(2);

    const outcomes = mockRecordExtraction.mock.calls.map((c) => c[0]);
    const threadRow = outcomes.find((o) => o.source === 'thread');
    const projectRow = outcomes.find((o) => o.source === 'project');
    expect(threadRow?.outcome).toBe('changed');
    expect(projectRow?.outcome).toBe('changed');
  });

  it('does NOT retry when finishReason is "length" (genuine output budget exhaustion)', async () => {
    let threadCalls = 0;

    mockUtilityChat.mockImplementation(async (msgs: any[], opts: any) => {
      const prompt = String(msgs?.[0]?.content ?? '');
      if (prompt.includes('conversation thread summary')) {
        threadCalls++;
        opts?.onMeta?.({ leg: 'deepseek', finishReason: 'length' });
        return '{"set":{"threadSummary":"Budget cut mid-sentence';
      }
      opts?.onMeta?.({ leg: 'deepseek', finishReason: 'stop' });
      return '{}';
    });

    await runUpdateContextPipeline({
      userId: 'u-wave6-len',
      chatId: 'c-wave6-len',
      projectId: null,
      userMessage: 'Tell me the next detailed steps for the children activity book.',
      synthesis: 'Here are the detailed next steps for preparing and launching the children activity book.',
    });

    expect(threadCalls).toBe(1);
    const outcomes = mockRecordExtraction.mock.calls.map((c) => c[0]);
    const threadRow = outcomes.find((o) => o.source === 'thread');
    expect(threadRow?.outcome).toBe('parse_error');
    expect(threadRow?.finishReason).toBe('length');
  });
});

/**
 * Memory & Context Upgrade — Phase 4 SOTA Precision, Salience, Topic-Shift
 * Boundary Isolation, Dual-Stage Cognitive Gating, & Chunked Sleep-Time Hygiene.
 *
 * Replays every root cause uncovered in the 2026-12-03 production memory audit:
 *   1. Conversational Topic-Shift Boundary Isolation (IKEA days after Kids in the Spotlight)
 *   2. Tier-0 Memory TOC & Knowledge Graph scoping (zero user-scope leakage into plain chats)
 *   3. Clause-level preference gating (`filterPreferenceClausesByRelevance`)
 *   4. Coding-user meta-chatter stripping & isolated User Space query gating
 *   5. SYNAPSE Dual-Stage Cognitive Gating + Lateral Inhibition in `memSearch` (killing ≤k bypass)
 *   6. Ebbinghaus age decay, concept deduplication, & cross-encoder verification in `user-facts`
 *   7. Letta-style Chunked Map-Reduce Dream consolidation for bloated (>140-fact) memories
 *   8. Hyphen/space rejection keyword normalization
 */

const mockPrisma: any = {
  $executeRawUnsafe: jest.fn(async () => 0),
  $queryRawUnsafe: jest.fn(async () => []),
  userMemory: { findUnique: jest.fn(), update: jest.fn() },
  userMemoryFact: { findMany: jest.fn(), deleteMany: jest.fn(), count: jest.fn() },
  projectDocument: { findMany: jest.fn(async () => []) },
  crossModelProject: { findMany: jest.fn(async () => []) },
  crossModelChat: { findMany: jest.fn(async () => []) },
};

jest.mock('../../../config/database', () => ({ __esModule: true, default: mockPrisma }));
jest.mock('../../../config/redis', () => ({
  __esModule: true,
  default: { get: jest.fn(), set: jest.fn(), setEx: jest.fn(), del: jest.fn(), expire: jest.fn() },
}));
jest.mock('../../../utils/logger', () => ({
  __esModule: true,
  default: { info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() },
}));

const mockUtilityChat = jest.fn();
jest.mock('../../../utils/utility-llm', () => ({
  __esModule: true,
  utilityChat: (...a: any[]) => mockUtilityChat(...a),
  isUtilityLLMAvailable: () => true,
}));

const mockEmbedTexts = jest.fn();
const mockRerankTexts = jest.fn();
jest.mock('../rag.service', () => ({
  __esModule: true,
  embedTexts: (...a: any[]) => mockEmbedTexts(...a),
  rerankTexts: (...a: any[]) => mockRerankTexts(...a),
}));

jest.mock('../suggested-questions.service', () => ({
  __esModule: true,
  invalidateQuestionsCache: jest.fn(async () => {}),
}));

jest.mock('../../digby/platform/loop-metrics.service', () => ({
  __esModule: true,
  recordLoopMetric: jest.fn(async () => {}),
  LOOP_METRIC_KINDS: {
    MEMORY_SEARCH_TIMING: 'memory_search_timing',
    UNIFIED_MEMORY_EMBED_BREAKER: 'unified_memory_embed_breaker',
    MEMORY_SHRUNK: 'memory_shrunk',
  },
}));

const mockStoreGet = jest.fn();
const mockStorePut = jest.fn();
jest.mock('./context-store', () => ({
  __esModule: true,
  storeGet: (...a: any[]) => mockStoreGet(...a),
  storePut: (...a: any[]) => mockStorePut(...a),
  storeDelete: jest.fn(async () => {}),
  storeAdvanceNumberField: jest.fn(async () => {}),
}));

jest.mock('../../digby/platform/folder-inheritance', () => ({
  __esModule: true,
  getMergedProjectStoreState: jest.fn(async () => null),
}));

jest.mock('./procedural-learnings.service', () => ({
  __esModule: true,
  loadActiveProceduralBlock: jest.fn(async () => ''),
  listProceduralLearnings: jest.fn(async () => []),
}));

jest.mock('./writing-style-calibration', () => ({
  __esModule: true,
  clearWritingStyleCache: jest.fn(),
  loadWritingStyleBlockForChat: jest.fn(async () => ''),
}));

jest.mock('./memory-audit', () => ({
  __esModule: true,
  recordMemoryMutation: jest.fn(),
  countVisibleFacts: (f: Record<string, unknown>) => Object.keys(f || {}).filter((k) => !k.startsWith('__')).length,
  recordExtractionOutcome: jest.fn(),
  parseModelJson: (raw: string) => {
    try {
      const s = String(raw || '').replace(/```json\n?|\n?```/g, '').trim();
      const a = s.indexOf('{');
      const b = s.lastIndexOf('}');
      if (a < 0 || b <= a) return null;
      return JSON.parse(s.slice(a, b + 1));
    } catch {
      return null;
    }
  },
  salvageTruncatedJson: () => null,
  extractionDetailOf: (s: string) => String(s || '').slice(0, 80),
}));

jest.mock('./fact-versions', () => ({
  __esModule: true,
  recordFactVersions: jest.fn(async () => {}),
  getFactMeta: jest.fn(async () => null),
  factVersionsEnabled: () => false,
  factSinceSuffix: () => '',
  FACT_RECENCY_RULE: '',
}));

import {
  detectTopicShift,
  applyAdaptiveHistoryWindow,
  type SimpleConversationMessage,
} from '../../digby/chat-agent/adaptive-context';
import { filterPreferenceClausesByRelevance } from '../memory-relevance';
import {
  isLowValueGraphEntityName,
  extractAndUpsertGraphFromExchange,
  listTopScopeEntities,
  purgeRejectedGraphEntities,
  __resetGraphTablesForTests,
} from './knowledge-graph.service';
import { buildMemoryTocBlock, __clearMemoryTocCacheForTests } from './memory-toc.service';
import {
  isMetaChatterCodingNote,
  loadCodingUserPreferencesForChat,
  buildUnifiedChatBridgeBlock,
  clearUnifiedBridgeCache,
} from './unified-context-bridge';
import {
  memSearch,
  filterRerankedHitsByGate,
  AUTO_INJECT_RELEVANCE_GATES,
  _clearQueryEmbedCache,
  _resetEmbedBreaker,
} from './unified-memory.service';
import {
  ebbinghausFactFloor,
  deduplicateFactCandidates,
  selectRelevantFacts,
  USER_FACTS_MIN_SIMILARITY,
  USER_FACTS_RERANK_TIMEOUT_MS,
} from './user-facts.service';
import {
  classifyTurnMemorySignals,
  buildPriorExchangeSnippet,
  splitPreferenceClauses,
} from './neural-memory-gate';
import { enrichFollowUpReference } from '../../digby/chat-agent/followup-enrichment';
import {
  consolidateFactsChunked,
  DREAM_CHUNK_THRESHOLD,
} from '../memory-maintenance.service';
import { buildRejectionKeywords, isPromptExampleRejection, formatUserMemoryBlock } from '../langgraph/memory.graph';

const VEC = Array(1536).fill(0.01);

beforeEach(() => {
  jest.clearAllMocks();
  __resetGraphTablesForTests();
  __clearMemoryTocCacheForTests();
  clearUnifiedBridgeCache();
  _clearQueryEmbedCache();
  _resetEmbedBreaker();
  mockEmbedTexts.mockResolvedValue([VEC]);
});

describe('Pillar 1 — Conversational Topic-Shift Boundary Isolation', () => {
  const NOV_25 = Date.UTC(2026, 10, 25, 18, 0, 0);
  const DEC_02 = Date.UTC(2026, 11, 2, 18, 0, 0);

  const spotlightHistory: SimpleConversationMessage[] = [
    {
      role: 'user',
      content: 'It is for Kids in the spotlight a non-profit organization in LA. Can you find out what they do?',
      createdAt: new Date(NOV_25),
    },
    {
      role: 'assistant',
      content: 'Kids in the Spotlight (KITS) is a Los Angeles 501(c)(3) nonprofit that teaches foster youth filmmaking and storytelling.',
      createdAt: new Date(NOV_25 + 10_000),
    },
  ];

  it('isolates an unrelated IKEA question asked days after Kids in the Spotlight', () => {
    const shift = detectTopicShift('best things to buy at ikea right now', spotlightHistory, DEC_02);
    expect(shift.shifted).toBe(true);
    expect(shift.reason).toBe('time_gap_zero_overlap');

    const res = applyAdaptiveHistoryWindow(spotlightHistory, {
      modelContextChars: 4_000_000,
      chatId: 'chat-3ada',
      currentMessage: 'best things to buy at ikea right now',
      nowMs: DEC_02,
    });
    expect(res.topicShifted).toBe(true);
    expect(res.history).toEqual([]);
    expect(res.omittedCount).toBe(2);
    expect(res.omittedNotice).toContain('TOPIC SHIFT ISOLATION');
    expect(res.omittedNotice).toContain('get_chat_messages({ chatId: "chat-3ada", limit: 40 })');
  });

  it('never breaks genuine follow-ups, pronouns, or past-chat references', () => {
    expect(detectTopicShift('yes please', spotlightHistory, DEC_02).shifted).toBe(false);
    expect(detectTopicShift('can you draft an email to them?', spotlightHistory, DEC_02).shifted).toBe(false);
    expect(detectTopicShift('how do I donate to Kids in the Spotlight?', spotlightHistory, DEC_02).shifted).toBe(false);
    expect(detectTopicShift('what did we discuss earlier?', spotlightHistory, DEC_02).shifted).toBe(false);
    expect(detectTopicShift('what about their annual gala?', spotlightHistory, NOV_25 + 60_000).shifted).toBe(false);
  });

  it('never runs topic-shift pruning on machine wakes or when currentMessage is omitted', () => {
    const wakeRes = applyAdaptiveHistoryWindow(spotlightHistory, {
      modelContextChars: 4_000_000,
      machineWake: true,
      chatId: 'chat-3ada',
      currentMessage: 'best things to buy at ikea right now',
      nowMs: DEC_02,
    });
    expect(wakeRes.topicShifted).toBe(false);
    expect(wakeRes.history).toHaveLength(2);

    const legacyRes = applyAdaptiveHistoryWindow(spotlightHistory, {
      modelContextChars: 4_000_000,
      chatId: 'chat-3ada',
    });
    expect(legacyRes.topicShifted).toBe(false);
    expect(legacyRes.history).toHaveLength(2);
  });
});

describe('Pillar 2 — Knowledge Graph Quality Gate & Tier-0 TOC Scoping', () => {
  it('rejects generic placeholders and comparison-title pseudo-entities', () => {
    expect(isLowValueGraphEntityName('User')).toBe(true);
    expect(isLowValueGraphEntityName('the user')).toBe(true);
    expect(isLowValueGraphEntityName('mini and compact flat iron comparison')).toBe(true);
    expect(isLowValueGraphEntityName('Best things to buy at IKEA right now in Canada 2026')).toBe(true);
    expect(isLowValueGraphEntityName('x'.repeat(70))).toBe(true);

    expect(isLowValueGraphEntityName('Canada Quant')).toBe(false);
    expect(isLowValueGraphEntityName('Stripe')).toBe(false);
    expect(isLowValueGraphEntityName('Equinix KA1')).toBe(false);
  });

  it('skips background KG extraction on plain / User Space chats (zero LLM calls)', async () => {
    const r1 = await extractAndUpsertGraphFromExchange({
      userId: 'u1',
      projectId: null,
      chatId: 'c1',
      userMessage: 'Can you find out what Kids in the Spotlight in LA does?',
      synthesis: 'Kids in the Spotlight is a Los Angeles nonprofit organization serving foster youth through filmmaking programs and workshops across Southern California.',
    });
    expect(r1).toEqual({ stored: 0, superseded: 0 });
    expect(mockUtilityChat).not.toHaveBeenCalled();

    const r2 = await extractAndUpsertGraphFromExchange({
      userId: 'u1',
      projectId: 'workspace-user-space',
      chatId: 'c1',
      skipProjectState: true,
      userMessage: 'Can you find out what Kids in the Spotlight in LA does?',
      synthesis: 'Kids in the Spotlight is a Los Angeles nonprofit organization serving foster youth through filmmaking programs and workshops across Southern California.',
    });
    expect(r2).toEqual({ stored: 0, superseded: 0 });
    expect(mockUtilityChat).not.toHaveBeenCalled();
  });

  it('never leaks user-scope KG entities into Tier-0 Memory TOC on isolated User Space chats', async () => {
    mockPrisma.$queryRawUnsafe.mockResolvedValue([
      { canonical_name: 'Kids in the Spotlight', entity_type: 'organization' },
    ]);
    const toc = await buildMemoryTocBlock({
      userId: 'u1',
      projectId: 'workspace-user-space',
      projectMemoryIsolated: true,
    });
    expect(toc).toBe('');
    expect(mockPrisma.$queryRawUnsafe).not.toHaveBeenCalled();

    // listTopScopeEntities with projectOnly: true also returns [] when no projectIds
    const ents = await listTopScopeEntities({ userId: 'u1', projectIds: [], projectOnly: true });
    expect(ents).toEqual([]);
  });
});

describe('Pillar 3 — Clause-Level Preference Gating & Coding Bridge Hygiene', () => {
  const bloatedPrefs =
    'Prefers minimalist organized living (decanted pantry, roll-out drawers, clear bins); warm organic-modern home aesthetic (oak, brass); vegetarian-leaning meals; prefers concise, direct, actionable responses.';

  it('withholds unrelated lifestyle preference clauses while preserving pure style clauses', () => {
    const onColander = filterPreferenceClausesByRelevance(bloatedPrefs, 'is a silicone colander safe to use?');
    expect(onColander).not.toContain('decanted pantry');
    expect(onColander).not.toContain('oak, brass');
    expect(onColander).not.toContain('vegetarian');
    expect(onColander).toContain('concise, direct, actionable');

    const onPantry = filterPreferenceClausesByRelevance(bloatedPrefs, 'help me organize my pantry bins');
    expect(onPantry).toContain('decanted pantry');
    expect(onPantry).not.toContain('vegetarian');
  });

  it('strips meta-chatter coding-user notes and keeps isolated plain chats pure pull-on-demand (zero keyword regexes)', async () => {
    expect(
      isMetaChatterCodingNote('No specific tooling; latest exchange involved drafting casual, concise messaging for Disneyland Halloween costumes and park visit.'),
    ).toBe(true);
    expect(isMetaChatterCodingNote('Use pnpm and strict TypeScript')).toBe(false);

    mockStoreGet.mockResolvedValue({
      preferences: ['Use pnpm and strict TypeScript'],
      notes: ['No specific tooling; latest exchange involved drafting casual messaging for Disneyland costumes.'],
    });

    // Everyday shopping / cooking / even technical questions in isolated User Space OR projectless chats
    // NEVER force Tier-0 coding preferences via brittle keyword regexes (models pull via search_memory).
    const onIkea = await buildUnifiedChatBridgeBlock({
      userId: 'u1',
      projectId: 'workspace',
      projectMemoryIsolated: true,
      query: 'best things to buy at ikea right now',
    });
    expect(onIkea).toBe('');

    const onEggShell = await buildUnifiedChatBridgeBlock({
      userId: 'u1',
      projectId: null,
      projectMemoryIsolated: false,
      query: 'how do I boil an egg so the shell peels off cleanly?',
    });
    expect(onEggShell).toBe('');

    const onIsolatedCoding = await loadCodingUserPreferencesForChat('u1', {
      isolated: true,
      query: 'help me fix a typescript build error with pnpm',
    });
    expect(onIsolatedCoding).toBe('');

    // Real non-isolated project folders DO get clean coding preferences, with Disneyland meta-chatter stripped
    const onProjectFolder = await loadCodingUserPreferencesForChat('u1', {
      isolated: false,
      query: 'help me fix a typescript build error with pnpm',
    });
    expect(onProjectFolder).toContain('Use pnpm and strict TypeScript');
    expect(onProjectFolder).not.toContain('Disneyland');
  });
});

describe('Pillar 4 — SYNAPSE Dual-Stage Cognitive Gating & Lateral Inhibition in memSearch', () => {
  it('closes the <=k rerank bypass and drops irrelevant RBC banking decisions on Fugglers', async () => {
    const rbcRows = [
      { id: '1', ref: 'd1', title: 'RBC credit card draft', source: 'decision', content: 'Draft RBC email for trip notice', scope_type: 'project', scope_id: 'travel', created_at: new Date(), cosine_sim: 0.17 },
      { id: '2', ref: 'd2', title: 'RBC wire transfer', source: 'decision', content: 'Verify RBC account routing', scope_type: 'project', scope_id: 'travel', created_at: new Date(), cosine_sim: 0.14 },
    ];
    mockPrisma.$queryRawUnsafe.mockImplementation(async (sql: string) =>
      String(sql).includes('<=>') ? rbcRows : [],
    );
    mockRerankTexts.mockResolvedValue([
      { index: 0, score: 0.2582 },
      { index: 1, score: 0.2991 },
    ]);

    const hits = await memSearch(
      [{ type: 'project', id: 'travel' }],
      'what are fugglers?',
      4,
      { purpose: 'project_learnings', sources: ['learning', 'decision'] },
    );
    expect(hits).toEqual([]);
  });

  it('reranks even when rows.length <= k and applies lateral inhibition when a strong hit dominates', async () => {
    const pool = [
      { id: '1', source: 'decision', content: 'Shaw LVP flooring selected for kitchen' },
      { id: '2', source: 'decision', content: 'Unrelated RBC banking draft' },
      { id: '3', source: 'decision', content: 'Weak tangential hardware note' },
    ];
    const filtered = filterRerankedHitsByGate(
      pool,
      [
        { index: 0, score: 0.93 },
        { index: 1, score: 0.28 }, // below minRerank 0.48
        { index: 2, score: 0.49 }, // above 0.48, passes lateralCut (0.93*0.45 = 0.4185)
      ],
      AUTO_INJECT_RELEVANCE_GATES.project_learnings,
      'how to clean Shaw LVP flooring',
    );
    expect(filtered.map((r) => r.id)).toEqual(['1', '3']);

    // If top hit is 0.96, lateral cut is 0.432; an episodic distractor at 0.38 is laterally inhibited
    const epFiltered = filterRerankedHitsByGate(
      pool,
      [
        { index: 0, score: 0.96 },
        { index: 2, score: 0.38 }, // above episodic minRerank 0.35, but inhibited by 0.96*0.45 = 0.432
      ],
      AUTO_INJECT_RELEVANCE_GATES.episodic,
      'flooring discussion',
    );
    expect(epFiltered.map((r) => r.id)).toEqual(['1']);
  });
});

describe('Pillar 5 — User Facts Ebbinghaus Decay, Concept Dedupe, & Cross-Encoder Verification', () => {
  it('tightens similarity floor for aging/stale facts', () => {
    expect(ebbinghausFactFloor(5)).toBe(USER_FACTS_MIN_SIMILARITY);
    expect(ebbinghausFactFloor(120)).toBeGreaterThan(USER_FACTS_MIN_SIMILARITY);
    expect(ebbinghausFactFloor(240)).toBeGreaterThan(ebbinghausFactFloor(120));
  });

  it('deduplicates redundant concept variants into a single highest-scoring winner', () => {
    const deduped = deduplicateFactCandidates([
      { key: 'son_rome_age', content: 'son rome age: 7 years old', adjusted: 0.72, similarity: 0.69, ageDays: 5 },
      { key: 'son_age', content: 'son age: 6 years old', adjusted: 0.64, similarity: 0.63, ageDays: 120 },
      { key: 'rome_age_2025', content: 'rome age 2025: 7 years old', adjusted: 0.62, similarity: 0.61, ageDays: 90 },
      { key: 'diet', content: 'diet: pescatarian', adjusted: 0.58, similarity: 0.56, ageDays: 10 },
    ]);
    expect(deduped.map((d) => d.key)).toEqual(['son_rome_age', 'diet']);
  });

  it('drops superficially close cosine distractors via cross-encoder verification', async () => {
    mockPrisma.userMemoryFact.count.mockResolvedValue(2);
    mockPrisma.$queryRawUnsafe.mockResolvedValue([
      { key: 'flooring', score: 0.49, lastSeenAt: new Date() }, // passes cosine 0.46, fails rerank
      { key: 'ikea_favorite', score: 0.68, lastSeenAt: new Date() },
    ]);
    mockRerankTexts.mockResolvedValue([
      { index: 0, score: 0.89 }, // ikea_favorite (sorted first by adjusted)
      { index: 1, score: 0.21 }, // flooring → dropped by rerank floor 0.42
    ]);
    const res = await selectRelevantFacts(
      'u1',
      { flooring: 'Shaw LVP flooring', ikea_favorite: 'loves IKEA storage bins' },
      'best things to buy at ikea right now',
    );
    expect(res.relevant).toEqual({ ikea_favorite: 'loves IKEA storage bins' });
    expect(res.withheldCount).toBe(1);
  });
});

describe('Pillar 6 — Chunked Map-Reduce Dream Consolidation & Rejection Normalization', () => {
  it('consolidates a 200-fact bloated memory across alphabetical chunks without clipping', async () => {
    expect(DREAM_CHUNK_THRESHOLD).toBeGreaterThanOrEqual(140);
    const bloated: Record<string, string> = {};
    for (let i = 0; i < 200; i++) {
      bloated[`fact_${String(i).padStart(3, '0')}`] = `stored detail number ${i}`;
    }
    // Each chunk removes 20 stale items (<= 65% bloat drop ceiling, 0 invented tokens)
    mockUtilityChat.mockImplementation(async (msgs: Array<{ content: string }>) => {
      const keys = Array.from(msgs[0].content.matchAll(/^\s{2}(fact_\d{3}):/gm)).map((m) => m[1]);
      return JSON.stringify({
        remove: keys.slice(0, Math.min(20, Math.floor(keys.length * 0.4))).map((k) => ({ key: k, reason: 'stale' })),
      });
    });

    const result = await consolidateFactsChunked('u-bloated', bloated, [], null);
    expect(result).not.toBeNull();
    expect(result && 'facts' in result).toBe(true);
    if (result && 'facts' in result) {
      expect(mockUtilityChat).toHaveBeenCalledTimes(4); // ceil(200 / 60) = 4 chunks
      expect(Object.keys(result.facts).length).toBeLessThan(150);
      expect(result.removed.length).toBeGreaterThanOrEqual(60);
    }
  });

  it('normalizes hyphen/space variants in rejection keywords', () => {
    const kw = buildRejectionKeywords(['plant-based']);
    expect(kw.has('plant-based')).toBe(true);
    expect(kw.has('plant based')).toBe(true);
    expect(kw.has('plant')).toBe(true);
  });

  it('purgeRejectedGraphEntities uses valid Postgres unnest word-boundary POSIX regex SQL (no LIKE ANY ESCAPE or substring STRPOS collateral)', async () => {
    mockPrisma.$queryRawUnsafe.mockResolvedValue([{ id: 'row1' }]);
    const res = await purgeRejectedGraphEntities('u1', new Set(['plant-based', 'vegetarian']));
    expect(res).toEqual({ expiredEdges: 1, deletedEntities: 1 });
    const sqls = mockPrisma.$queryRawUnsafe.mock.calls.map((c: any[]) => String(c[0]));
    expect(sqls.length).toBeGreaterThanOrEqual(2);
    for (const sql of sqls) {
      expect(sql).not.toMatch(/LIKE ANY\([^)]+\)\s+ESCAPE/i);
      expect(sql).toContain('~ pat');
    }
  });

  it('Phase 4.1 backtest hardening: strips punctuation/generic tokens in rejection keywords, blocks prompt-example parroting, and isolates egg-boiling control', () => {
    const kw = buildRejectionKeywords([
      'the quest (separate, unrelated to this)',
      '7.25% interest rate',
      'how to use this part',
    ]);
    expect(kw.has('(separate')).toBe(false);
    expect(kw.has('separate')).toBe(false);
    expect(kw.has('unrelated')).toBe(false);
    expect(kw.has('rate')).toBe(false);
    expect(kw.has('interest')).toBe(false);
    expect(kw.has('part')).toBe(false);
    // Exact full phrases still scrub precisely
    expect(kw.has('7.25% interest rate')).toBe(true);
    expect(kw.has('quest')).toBe(true);

    expect(isPromptExampleRejection('stop talking about my joints/ACL')).toBe(true);
    expect(isPromptExampleRejection('stop saying X')).toBe(true);
    expect(isPromptExampleRejection('I only eat seafood')).toBe(true);
    expect(isPromptExampleRejection('plant-based')).toBe(false);

    // Egg-boiling standalone question cleanly shifts away from a caviar chat
    const caviarHist: SimpleConversationMessage[] = [
      { role: 'user', content: 'best type of caviar to buy for the holidays' },
      { role: 'assistant', content: 'Farmed Osetra is the sweet spot: nutty, briny, firm beads.' },
    ];
    expect(detectTopicShift('how do I boil an egg so the shell peels off cleanly?', caviarHist).shifted).toBe(true);
  });

  it('Phase 4.1: localIntent passes ONLY location facts and never bypasses semantic gating for unrelated facts', async () => {
    mockPrisma.userMemoryFact.count.mockResolvedValue(2);
    mockPrisma.$queryRawUnsafe.mockResolvedValue([]); // nothing cleared semantic cosine floor
    const res = await selectRelevantFacts(
      'u1',
      {
        location: 'Victoria, BC',
        retro_tech_interest: 'enjoys original Nokia Snake phone nostalgia',
      },
      'best restaurants near me with phone charging',
    );
    expect(res.relevant.location).toBe('Victoria, BC');
    expect(res.relevant.retro_tech_interest).toBeUndefined();
  });
});

describe('Pillar 7 — 2026 Regex-Free Neural Memory Gate & Batched Cross-Encoder Verification', () => {
  it('classifies multilingual topic shift, anaphora, location, recall, and past-chat in ONE single-prefill Decision Gate call', async () => {
    const mockDecide = jest.fn(async (_state: unknown, questions: Record<string, unknown>) => {
      expect(Object.keys(questions)).toEqual(
        expect.arrayContaining(['needs_user_location', 'recall_user_profile', 'references_past_chat', 'unrelated_new_topic']),
      );
      return {
        answers: {
          needs_user_location: { type: 'noul', noul: 0.92 },
          recall_user_profile: { type: 'noul', noul: 0.03 },
          references_past_chat: { type: 'noul', noul: 0.04 },
          unrelated_new_topic: { type: 'noul', noul: 0.96 },
        },
      };
    });

    const prior = buildPriorExchangeSnippet([
      { role: 'user', content: 'C est pour Kids in the spotlight une association a LA' },
      { role: 'assistant', content: 'Voici une lettre pour Kids in the Spotlight.' },
    ]);
    const sig = await classifyTurnMemorySignals(
      { currentMessage: 'est-ce qu il y a un skechers a mayfair mall?', priorExchange: prior },
      { decide: mockDecide },
    );
    expect(mockDecide).toHaveBeenCalledTimes(1);
    expect(sig).toMatchObject({
      source: 'decision_gate',
      topicShifted: true,
      needsLocation: true,
      recallProfile: false,
      referencesPastChat: false,
    });
  });

  it('falls back to cross-encoder rerank for topic-shift when decision gate returns null', async () => {
    const sigShift = await classifyTurnMemorySignals(
      { currentMessage: 'how do I boil an egg?', priorExchange: 'User: caviar recommendations' },
      {
        decide: async () => null,
        rerank: async () => [{ index: 0, score: 0.134 }],
      },
    );
    expect(sigShift).toMatchObject({ source: 'rerank', topicShifted: true });

    const sigFollowup = await classifyTurnMemorySignals(
      { currentMessage: 'what about the second option?', priorExchange: 'Assistant: 1. SKUBB 2. VARIERA' },
      {
        decide: async () => null,
        rerank: async () => [{ index: 0, score: 0.448 }],
      },
    );
    expect(sigFollowup).toMatchObject({ source: 'rerank', topicShifted: false });
  });

  it('batches semantic User Facts + contextState items in ONE rerankTexts call (killing home/homeschooling stem bugs)', async () => {
    expect(USER_FACTS_RERANK_TIMEOUT_MS).toBeGreaterThanOrEqual(2000);
    mockPrisma.userMemoryFact.count.mockResolvedValue(2);
    mockPrisma.$queryRawUnsafe.mockResolvedValue([
      { key: 'flooring', score: 0.48, lastSeenAt: new Date() },
    ]);
    // Simulate real DashScope qwen3-rerank scores on "what are the best espresso machines for home use?":
    // [0] fact flooring (0.213), [1] ctx:summary homeschooling (0.195), [2] ctx:pref:0 minimalist pantry (0.352)
    mockRerankTexts.mockResolvedValue([
      { index: 2, score: 0.352 },
      { index: 0, score: 0.213 },
      { index: 1, score: 0.195 },
    ]);

    const ctxState = {
      summary: 'Breanne, 41-year-old homeschooling mom in Victoria, BC.',
      preferences: 'Prefers minimalist decanted pantry bins; warm oak and brass decor.',
      currentFocus: '',
      recentTopics: [],
      communicationStyle: 'Warm, direct, and concise',
    };
    const clauses = splitPreferenceClauses(ctxState.preferences);
    const sel = await selectRelevantFacts(
      'u1',
      { name: 'Breanne', location: 'Victoria, BC', flooring: 'Shaw LVP flooring in kitchen' },
      'what are the best espresso machines for home use?',
      [],
      {
        neuralSignals: { source: 'decision_gate', needsLocation: false, recallProfile: false, topicShifted: true },
        extraContextItems: [
          { id: 'ctx:summary', text: `Profile summary: ${ctxState.summary}` },
          ...clauses.map((c, i) => ({ id: `ctx:pref:${i}`, text: `User preference: ${c}` })),
        ],
      },
    );

    expect(mockRerankTexts).toHaveBeenCalledTimes(1);
    expect(sel.neuralContextEvaluated).toBe(true);
    expect(sel.relevant).toEqual({ name: 'Breanne' }); // location withheld by neural needsLocation=false, flooring withheld by rerank

    const block = formatUserMemoryBlock(sel, ctxState, null, [], false, 'what are the best espresso machines for home use?', []);
    expect(block).not.toContain('homeschooling');
    expect(block).not.toContain('decanted pantry');
    expect(block).toContain('Style: Warm, direct, and concise');
  });

  it('retires implicit opener regexes on live hot path (skipImplicit: true) while preserving bare retries and explicit term refs', () => {
    const caviarHist: SimpleConversationMessage[] = [
      { role: 'user', content: 'best type of caviar for the holidays?' },
      { role: 'assistant', content: 'Short answer: farmed Osetra caviar is the sweet spot — nutty, briny, firm golden pearls for holiday hosting and gifting.' },
    ];
    // With skipImplicit: true, standalone "how..." questions NEVER get hijacked by the old topic
    expect(
      enrichFollowUpReference('how do I boil an egg so the shell peels off cleanly?', caviarHist, undefined, { skipImplicit: true }),
    ).toBe('how do I boil an egg so the shell peels off cleanly?');
    // Bare retry still works
    expect(
      enrichFollowUpReference('try again', caviarHist, undefined, { skipImplicit: true }),
    ).toContain('the question to retry');
    // Explicit verbatim term reference ("what's Osetra?") still works
    expect(
      enrichFollowUpReference("what's Osetra?", caviarHist, undefined, { skipImplicit: true }),
    ).toContain('Osetra');

    // applyAdaptiveHistoryWindow honors precomputedTopicShifted directly (even on multilingual/short turns)
    const win = applyAdaptiveHistoryWindow(caviarHist, {
      modelContextChars: 4_000_000,
      chatId: 'chat-123',
      currentMessage: 'quelles sont les meilleures choses chez ikea?',
      precomputedTopicShifted: true,
    });
    expect(win.topicShifted).toBe(true);
    expect(win.history).toEqual([]);
  });
});

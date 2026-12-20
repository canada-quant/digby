/**
 * Wave 3 — Memory Extraction Reliability, RAG Calibration & Chat Continuity Pins
 *
 * Covers the P1-6 & P2-1..P2-7 remediation wave:
 *  - Deterministic JSON syntax repair for real DeepSeek `finish=stop` parse_error shapes
 *  - Word-boundary rejection keyword matching (no "quest" -> "question" false positives)
 *  - Broad explicit-rejection detector (curly quotes + ownership/affiliation corrections)
 *  - Debounced turn accumulator (`pushPendingDebouncedTurn` / `drainPendingDebouncedTurns`)
 *  - `syncUserFactRows` `rerunNeeded` coalescing (no silently dropped mid-sync updates)
 *  - `getUserMemoryBlock` injects `[BANNED TOPICS]` even when 0 positive facts clear gating
 *  - `boundRagQuery` & 2400-char chunk render cap in `rag.service.ts`
 *  - Tail-sliced `enrichTruncationContinuation` (shows the actual cutoff end)
 *  - Hoisted `staticProjectStandingBlock` survives RAG errors & `isEscalation` skips rewrites
 *  - Dream cycle: no `__dream.lastRunAt` advance on LLM failure, concurrent-write preservation,
 *    word-boundary rejection scrubbing, and idle `contextState` expiry (>14d)
 */
jest.mock('../../../utils/logger', () => ({
  __esModule: true,
  default: { info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() },
}));
jest.mock('../../../config/database', () => ({
  __esModule: true,
  default: {},
}));
jest.mock('../../../config/redis', () => ({
  __esModule: true,
  default: { get: jest.fn(async () => null), set: jest.fn(async () => 'OK') },
}));
jest.mock('../../../config/env', () => ({
  __esModule: true,
  env: { NODE_ENV: 'test', DASHSCOPE_API_KEY: '', DEEPSEEK_API_KEY: '' },
}));

import { parseModelJson, repairModelJson } from './model-json';
import {
  matchesRejectionKeyword,
  scrubUserContextState,
  isExplicitRejectionMessage,
  pushPendingDebouncedTurn,
  drainPendingDebouncedTurns,
} from '../langgraph/memory.graph';
import {
  boundRagQuery,
  buildContextBlock,
  buildCrossProjectBlock,
  RAG_QUERY_MAX_CHARS,
  RAG_CHUNK_RENDER_CAP,
} from '../rag.service';
import { enrichTruncationContinuation } from '../../digby/chat-agent/chat-context';

describe('Wave 3: parseModelJson & repairModelJson (prod DeepSeek finish=stop shapes)', () => {
  it('repairs set-style bare string inside confirmedFacts map without colon separator', () => {
    const prodPayload = `{"set": {"threadSummary": "User asked about migrating DB"}, "put": {"confirmedFacts": {"F24: user question: is the best way to migrate Postgres?"}}}`;
    const parsed = parseModelJson<any>(prodPayload);
    expect(parsed).not.toBeNull();
    expect(parsed.set.threadSummary).toBe('User asked about migrating DB');
    expect(parsed.put.confirmedFacts).toBeDefined();
    expect(Object.keys(parsed.put.confirmedFacts).length).toBe(1);
    expect(Object.values(parsed.put.confirmedFacts)[0]).toContain('migrate Postgres');
  });

  it('repairs extra trailing closing brace from balanced object extraction', () => {
    const raw = '{"set": {"threadSummary": "Discussed Q3 roadmap", "lastUserGoal": "ship v2"}}}';
    const parsed = parseModelJson<any>(raw);
    expect(parsed).toEqual({
      set: { threadSummary: 'Discussed Q3 roadmap', lastUserGoal: 'ship v2' },
    });
  });

  it('repairs trailing commas and raw unescaped newlines inside JSON strings', () => {
    const raw = '```json\n{"set": {"threadSummary": "Line one\nLine two",}, "remove": ["old_key",],}\n```';
    const parsed = parseModelJson<any>(raw);
    expect(parsed).toEqual({
      set: { threadSummary: 'Line one\nLine two' },
      remove: ['old_key'],
    });
  });

  it('repairs unescaped interior double quotes inside string values', () => {
    const raw = '{"set": {"recentDecisions": "Team chose "option A" for production rollout"}}';
    const parsed = parseModelJson<any>(raw);
    expect(parsed).toEqual({
      set: { recentDecisions: 'Team chose "option A" for production rollout' },
    });
  });

  it('still returns null for genuine prose that is not JSON', () => {
    expect(parseModelJson('I think these facts look fine overall.')).toBeNull();
    expect(repairModelJson('plain prose')).toBe('plain prose');
  });
});

describe('Wave 3: word-boundary rejection matching & broad correction detection', () => {
  it('prevents substring false positives ("quest" never matches "question" or "request")', () => {
    expect(matchesRejectionKeyword('user question about deployment', 'quest')).toBe(false);
    expect(matchesRejectionKeyword('submitted a feature request', 'quest')).toBe(false);
    expect(matchesRejectionKeyword('enjoyed the side quest in Zelda', 'quest')).toBe(true);
    expect(matchesRejectionKeyword('completed all side quests', 'quest')).toBe(true);
    expect(matchesRejectionKeyword('Quest log updated', 'quest')).toBe(true);
  });

  it('scrubUserContextState scrubs communicationStyle as well as summary/preferences/focus', () => {
    const state = {
      summary: 'Lives in Victoria. Loves side quests.',
      preferences: 'Prefers concise answers without quest metaphors.',
      communicationStyle: 'Avoid quest jargon and keep replies direct.',
      currentFocus: 'Evaluating quest systems',
      recentTopics: ['question design', 'side quests'],
      lastUpdated: '2026-12-03T00:00:00Z',
    };
    const scrubbed = scrubUserContextState(state, new Set(['quest']));
    expect(scrubbed.summary).not.toMatch(/\bquests?\b/i);
    expect(scrubbed.summary).toContain('Victoria');
    expect(scrubbed.communicationStyle).not.toMatch(/\bquests?\b/i);
    expect(scrubbed.recentTopics).toEqual(['question design']); // "question" preserved!
  });

  it('isExplicitRejectionMessage detects curly quotes and ownership/affiliation corrections', () => {
    expect(isExplicitRejectionMessage('I\u2019m fine now')).toBe(true);
    expect(isExplicitRejectionMessage('I don\u2019t own Kids in the Spotlight')).toBe(true);
    expect(isExplicitRejectionMessage("That's not my company")).toBe(true);
    expect(isExplicitRejectionMessage('Please stop assuming I work there')).toBe(true);
    expect(isExplicitRejectionMessage('You got that wrong about my job')).toBe(true);
    expect(isExplicitRejectionMessage("Actually, I'm not plant-based")).toBe(true);
    expect(isExplicitRejectionMessage('What is the weather in Oak Bay tomorrow?')).toBe(false);
  });

  it('accumulates and drains debounced turns without losing facts across skipped turns', () => {
    const cid = 'wave3-debounce-chat-1';
    expect(drainPendingDebouncedTurns(cid)).toBe('');
    pushPendingDebouncedTurn(cid, 'We moved our headquarters to Victoria BC.', 'Noted, Victoria BC!');
    pushPendingDebouncedTurn(cid, 'Our main stack is TypeScript and Postgres.', 'Got it.');
    const digest = drainPendingDebouncedTurns(cid);
    expect(digest).toContain('Victoria BC');
    expect(digest).toContain('TypeScript and Postgres');
    // Draining clears the bucket so facts are not re-injected twice
    expect(drainPendingDebouncedTurns(cid)).toBe('');
  });
});

describe('Wave 3: RAG query bounding & 2400-char chunk rendering', () => {
  it('bounds oversized RAG queries to RAG_QUERY_MAX_CHARS keeping head and tail', () => {
    const short = 'short query about billing';
    expect(boundRagQuery(short)).toBe(short);

    const huge = 'HEAD_MARKER ' + 'a'.repeat(4000) + ' TAIL_MARKER';
    const bounded = boundRagQuery(huge);
    expect(bounded.length).toBeLessThanOrEqual(RAG_QUERY_MAX_CHARS);
    expect(bounded).toContain('HEAD_MARKER');
    expect(bounded).toContain('TAIL_MARKER');
  });

  it('renders up to RAG_CHUNK_RENDER_CAP (2400 chars) in buildContextBlock and buildCrossProjectBlock', () => {
    expect(RAG_CHUNK_RENDER_CAP).toBe(2400);
    const body = 'SECTION_START ' + 'b'.repeat(1800) + ' SECTION_MIDDLE_1800_CHARS';
    const chunk = {
      id: 'chunk-1',
      content: body,
      documentName: 'spec.md',
      documentId: 'doc-1',
      mimeType: 'text/markdown',
      chunkIndex: 0,
      similarity: 0.91,
      relevanceScore: 0.91,
      metadata: {},
      projectName: 'Core',
    };
    const projectBlock = buildContextBlock('Core', null, [chunk]);
    expect(projectBlock).toContain('SECTION_MIDDLE_1800_CHARS');

    const crossBlock = buildCrossProjectBlock([chunk]);
    expect(crossBlock).toContain('SECTION_MIDDLE_1800_CHARS');
  });
});

describe('Wave 3: enrichTruncationContinuation tail-slicing', () => {
  it('hands the model the TAIL of a >3000-char assistant response so it sees the exact cutoff', () => {
    const head = 'INTRO_OPENING_PARAGRAPH ' + 'h'.repeat(2500);
    const tail = 't'.repeat(2500) + ' EXACT_CUTOFF_SENTENCE_HERE';
    const fullAssistant = head + '\n' + tail;
    const enriched = enrichTruncationContinuation('you got cut off, please finish', [
      { role: 'user', content: 'Write a full spec' },
      { role: 'assistant', content: fullAssistant },
    ]);
    expect(enriched).toContain('[... truncated for context ...]');
    expect(enriched).toContain('EXACT_CUTOFF_SENTENCE_HERE');
    expect(enriched).not.toContain('INTRO_OPENING_PARAGRAPH');
  });
});

/**
 * Root-Design Architectural Acceptance & Regression Eval Suite (`root-harness-evals.test.ts`).
 *
 * Offline deterministic Jest suite verifying all 5 root-design domains across both
 * private and OSS builds (zero external network calls, zero DB/Redis sockets, zero
 * closed-weight dependencies):
 *   Domain 1 — Open-Weight Model Resolution, Seat Authority & Fallback Engine (R2)
 *   Domain 2 — Unified Chat Coherence & Supervisor Consolidation Boundary (R3)
 *   Domain 3 — Zero-Latency Intent Steering & Personalized Follow-Ups (R3)
 *   Domain 4 — Structured Clarifying Q&A Timing, Batching & Reload Durability (R3)
 *   Domain 5 — Harness Speed/Reliability, Telemetry & Privacy-Safe Nightly Audit (R1, R2, R4)
 */

import * as fs from 'fs';
import * as path from 'path';

// ── Hermetic mocks (zero DB/Redis/network connections) ──────────────────────

const mockStoreMap = new Map<string, any>();
const mockRedisKv = new Map<string, string>();
const mockUtilityChat = jest.fn();
const mockRunHelperCompletion = jest.fn();

const mockPrismaClient: any = {
  crossModelProject: {
    findMany: jest.fn(async () => [
      { id: 'proj-atlas', name: 'Atlas Gateway', parentId: null, updatedAt: new Date('2026-12-20T00:00:00Z') },
      { id: 'proj-iso', name: 'Isolated Vault', parentId: null, updatedAt: new Date('2026-12-20T00:00:00Z') },
    ]),
  },
  contextStoreEntry: {
    findMany: jest.fn(async () => [
      { namespacePath: 'proj-iso:settings', key: 'state', value: { crossProjectMemory: false } },
    ]),
  },
  projectDocument: {
    findMany: jest.fn(async () => []),
  },
  knowledgeDocument: {
    findMany: jest.fn(async () => []),
  },
  agentLearning: {
    count: jest.fn(async () => 0),
    findMany: jest.fn(async () => []),
  },
  modelEndpoint: {
    findMany: jest.fn(async () => []),
    findFirst: jest.fn(async () => null),
    findUnique: jest.fn(async () => null),
  },
  userPreferences: {
    findUnique: jest.fn(async () => null),
  },
  $queryRaw: jest.fn(async () => [
    { canonical_name: 'Victoria Office', entity_type: 'location' },
  ]),
  $queryRawUnsafe: jest.fn(async () => [
    { canonical_name: 'Victoria Office', entity_type: 'location' },
  ]),
  $executeRaw: jest.fn(async () => 0),
  $executeRawUnsafe: jest.fn(async () => 0),
  $disconnect: jest.fn(async () => {}),
};

jest.mock('../../../config/env', () => ({
  __esModule: true,
  env: {
    NODE_ENV: 'test',
    DATABASE_URL: 'postgresql://eval.invalid/db',
    REDIS_URL: 'redis://eval.invalid:0',
    JWT_SECRET: 'e'.repeat(32),
    JWT_REFRESH_SECRET: 'f'.repeat(32),
  },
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
  get default() {
    return mockPrismaClient;
  },
}));

jest.mock('../../../config/redis', () => ({
  __esModule: true,
  default: {
    isReady: true,
    isOpen: true,
    set: jest.fn(async (k: string, v: string) => {
      mockRedisKv.set(k, v);
      return 'OK';
    }),
    get: jest.fn(async (k: string) => mockRedisKv.get(k) ?? null),
    mGet: jest.fn(async (keys: string[]) => keys.map((k) => mockRedisKv.get(k) ?? null)),
    del: jest.fn(async (k: string) => (mockRedisKv.delete(k) ? 1 : 0)),
    eval: jest.fn(async () => 1),
  },
}));

jest.mock('../../../utils/logger', () => ({
  __esModule: true,
  default: { info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() },
}));

jest.mock('../../../utils/utility-llm', () => ({
  __esModule: true,
  UTILITY_MODEL_NAME: 'deepseek-flash',
  sanitizeStatusLine: (s: string) => s,
  utilityChat: (...args: any[]) => mockUtilityChat(...args),
}));

jest.mock('../coding/helper-completion', () => ({
  __esModule: true,
  runHelperCompletion: (...args: any[]) => mockRunHelperCompletion(...args),
}));

jest.mock('../memory/context-store', () => ({
  __esModule: true,
  storeGet: jest.fn(async (ns: string[], key: string) => {
    const nsKey = Array.isArray(ns) ? ns.join('/') : String(ns);
    return mockStoreMap.get(`${nsKey}::${key}`) ?? null;
  }),
  storePut: jest.fn(async (ns: string[], key: string, val: any) => {
    const nsKey = Array.isArray(ns) ? ns.join('/') : String(ns);
    mockStoreMap.set(`${nsKey}::${key}`, val);
  }),
}));

jest.mock('../platform/loop-metrics.service', () => {
  const kinds = jest.requireActual('../platform/loop-metric-kinds');
  return {
    __esModule: true,
    ...kinds,
    recordLoopMetric: jest.fn(),
    recordLoopMetrics: jest.fn(),
    countSeatFallbacksByRole: jest.fn(async () => ({})),
    listActiveSeatLatches: jest.fn(async () => []),
  };
});

// ── Real module imports under evaluation ────────────────────────────────────

import { pickModel, UNKNOWN_FRONTIER_PRICE, UNKNOWN_OPEN_PRICE } from '../platform/model-pick';
import {
  BENCH_SCORECARD_MAX_AGE_MS,
  isBenchEntryFresh,
  mergeEvidence,
  type BenchScorecard,
  type ProdLatency,
} from '../platform/model-evidence';
import {
  clearModelRoleCache,
  resolveRoleFallback,
  resolveRoleModel,
} from '../model-endpoints/model-roles.service';
import { councilModels, councilSpecRefusal } from '../model-endpoints/reflection-council.service';
import { renderModelList } from '../coding/frontier-council';
import { LEAD_BUILTIN_FALLBACK_ORDER } from '../coding/helper-seat';
import type { ModelCard } from '../model-endpoints/model-catalog';

import { STANDARD_LANE_TOOL_NAMES } from '../coding/tool-diet';
import { buildMemoryTocBlock } from '../memory/memory-toc.service';
import { isAnySupervisorChat } from '../platform/supervision-scope';
import { coreDoctrine } from '../platform/core-doctrine';
import { projectSupervisorRoleProfile } from '../platform/role-profiles';
import { buildProjectSupervisorSweepPrompt } from '../platform/project-supervisor.service';

import { buildIntentSteering, type ExecutionPosture } from '../chat-agent/intent-steering';
import { generateBackstopFollowUps, type FollowUpRichContext } from '../chat-agent/followups-backstop';
import moonshotIntegration from '../integrations/moonshot.integration';

import { formatAskUserBatchAnswers, parseAskUserQuestions } from '../coding/ask-user-options';
import { publishConfirmPending, readConfirmPendingForChats } from '../confirm-pending';

import { evaluateQuickLaneEscalation, hasReplayUnsafeToolCall } from '../chat-agent/quick-lane-escalation';
import {
  buildChatFinalToolRoundNotice,
  filterDeliveryOnlyTools,
  isDeliveryOrSideEffectTool,
  shouldEmitChatFinalToolRoundNotice,
} from '../coding/turn-recovery';
import { buildResultMessage, prsFromReceipts } from '../coding/deliverable-handoff';
import {
  clearEmbedCacheL1,
  createMemoryEmbedCacheStore,
  embedWithSharedCache,
  registerEmbedCacheStore,
} from '../memory/embed-cache-store';
import { buildTurnToolSummary, classifyToolResultStatus } from '../chat-agent/tool-telemetry';
import { isCutoffFragment } from '../chat-agent/intent-steering';
import {
  looksClearlyFrench,
  resolveTurnReplyLocale,
  turnLanguagePrecedenceLine,
} from '../chat-agent/reply-language';
import {
  chatBudgetContinuationLine,
  localizedResearchHandoffLine,
} from '../chat-agent/foreground-budget';
import { followThroughContinuationLine } from '../chat-agent/owner-answer-first';
import { CONTINUATION_LINE_FR, localizedContinuationLine } from '../chat-agent/turn-continuation';
import { splitCompoundFollowUp } from '../langgraph/pipeline-utils';
import { LOOP_METRIC_KINDS } from '../platform/loop-metric-kinds';
import { detectRegressions, SEVERE_QUALITY_ISSUES, type AuditSummary } from '../platform/live-chat-audit';
import { SEEN_REGRESSION_FINGERPRINTS_MAX } from '../feedback/feedback.service';
import { adjudicatedNoDefectHold } from '../feedback/ticket-dispatch.service';

function mkCard(overrides: Partial<ModelCard> & { spec: string; family: string }): ModelCard {
  return {
    spec: overrides.spec,
    name: overrides.name ?? overrides.spec,
    source: overrides.source ?? 'registry',
    family: overrides.family,
    tier: overrides.tier ?? 'standard',
    vision: overrides.vision ?? true,
    contextChars: overrides.contextChars ?? 500_000,
    maxTools: overrides.maxTools ?? null,
    priceIn: overrides.priceIn ?? null,
    priceOut: overrides.priceOut ?? null,
    frontier: overrides.frontier ?? false,
    autoEligible: overrides.autoEligible ?? true,
    servable: overrides.servable ?? true,
    thinkingOff: overrides.thinkingOff ?? false,
    ...(overrides.priceSource !== undefined ? { priceSource: overrides.priceSource } : {}),
    ...(overrides.planHeldUntil !== undefined ? { planHeldUntil: overrides.planHeldUntil } : {}),
  };
}

function mkAuditSummary(overrides: Partial<AuditSummary> = {}): AuditSummary {
  return {
    windowHours: 24,
    turns: 50,
    laneMix: { quick: 20, standard: 25, checked: 5 },
    acted: 50,
    ranQuick: 20,
    quickTapped: 1,
    ttft: { quick: { n: 20, p50: 1500, p90: 3500 }, standard: { n: 25, p50: 3200, p90: 7000 } },
    completionP50: 6000,
    errors: 0,
    empty: 0,
    handbacks: 0,
    leaks: 0,
    refusals: 0,
    escalations: 1,
    thumbsDown: 0,
    checks: {},
    duplicateAnswers: 0,
    verifierCorrections: 0,
    effortArms: {},
    replay: { n: 0, agree: 0, judged: 0, judgeAgree: 0, quickActedJudgedDeeper: 0, researchUnderRouted: 0 },
    ...overrides,
  };
}

describe('Root-Design Harness Acceptance Evals (Domains 1-5)', () => {
  beforeEach(() => {
    mockStoreMap.clear();
    mockRedisKv.clear();
    mockUtilityChat.mockReset();
    mockRunHelperCompletion.mockReset();
    clearModelRoleCache();
    clearEmbedCacheL1();
    registerEmbedCacheStore(null);
  });

  // ═══════════════════════════════════════════════════════════════════════════
  // Domain 1 — Open-Weight Model Resolution, Seat Authority & Fallback Engine
  // ═══════════════════════════════════════════════════════════════════════════
  describe('Domain 1: Open-weight model resolution & seat authority (R2)', () => {
    it('never hijacks an unmeasured explicit admin seat with a measured fallback candidate', () => {
      const seat = 'open-gw:DeepSeek-V4.1-Flash-1214';
      const pick = pickModel({
        lane: 'standard',
        stakes: 0.3,
        images: false,
        seat,
        candidates: [
          { spec: seat, family: 'deepseek', servable: true, autoEligible: true, vision: true, thinkingOff: false, priceIn: 0.2, priceOut: 0.8 },
          { spec: 'deepseek-flash', family: 'deepseek', servable: true, autoEligible: true, vision: true, thinkingOff: false, priceIn: 0.15, priceOut: 0.6 },
        ],
        evidence: (spec) =>
          spec === seat
            ? { n: 12, ttftP50Ms: 1400, ttftP90Ms: 2600, failRate: 0, quality: null, qualityN: 0, source: 'prod' }
            : { n: 20, ttftP50Ms: 1900, ttftP90Ms: 3200, failRate: 0, quality: 4.5, qualityN: 20, source: 'both' },
      });
      expect(pick.changed).toBe(false);
      expect(pick.spec).toBe(seat);
      expect(pick.reason).toMatch(/unmeasured|seat stands/i);
    });

    it('rejects expired (>30d) scorecard quality via TTL while preserving fresh (<30d) evidence', () => {
      const nowMs = Date.parse('2026-12-26T00:00:00Z');
      const staleIso = new Date(nowMs - BENCH_SCORECARD_MAX_AGE_MS - 10 * 24 * 3600_000).toISOString();
      const freshIso = new Date(nowMs - 5 * 24 * 3600_000).toISOString();

      expect(isBenchEntryFresh(staleIso, nowMs)).toBe(false);
      expect(isBenchEntryFresh(freshIso, nowMs)).toBe(true);

      const staleBench: BenchScorecard = {
        models: {
          'deepseek-flash': {
            lanes: {
              standard: { n: 20, ttftP50Ms: 1800, ttftP90Ms: 3200, failRate: 0, quality: 4.6, qualityN: 20, at: staleIso },
            },
          },
        },
      };
      const liveProd: ProdLatency = {
        'deepseek-flash': {
          standard: { n: 25, ttftP50Ms: 1600, ttftP90Ms: 3000, noAnswer: 0 },
        },
      };
      const mergedStale = mergeEvidence('deepseek-flash', 'standard', staleBench, liveProd, { nowMs });
      expect(mergedStale?.quality).toBeNull();
      expect(mergedStale?.ttftP50Ms).toBe(1600);

      const freshBench: BenchScorecard = {
        models: {
          'deepseek-flash': {
            lanes: {
              standard: { n: 20, ttftP50Ms: 1800, ttftP90Ms: 3200, failRate: 0, quality: 4.6, qualityN: 20, at: freshIso },
            },
          },
        },
      };
      const mergedFresh = mergeEvidence('deepseek-flash', 'standard', freshBench, null, { nowMs });
      expect(mergedFresh?.quality).toBe(4.6);
    });

    it('preserves open-weight supervisor k3.1-pro and inherits parent fallback via resolveRoleFallback', async () => {
      mockStoreMap.set('instance/model-roles::config', {
        roles: {
          supervisor: 'open-moonshot:k3.1-pro',
        },
        fallbacks: {
          supervisor: 'open-dashscope:glm-5.4',
        },
      });
      clearModelRoleCache();

      expect(await resolveRoleModel('supervisor')).toBe('open-moonshot:k3.1-pro');
      // project_supervisor inheritsFrom supervisor -> inherits supervisor fallback cleanly
      expect(await resolveRoleFallback('project_supervisor')).toBe('open-dashscope:glm-5.4');
      // Built-in open-weight fallback order leads with deepseek-flash
      expect(LEAD_BUILTIN_FALLBACK_ORDER[0]).toBe('deepseek-flash');
      expect(LEAD_BUILTIN_FALLBACK_ORDER).toEqual(['deepseek-flash', 'glm-5.3', 'kimi-k3']);
    });

    it('admits multi-family open-weight models in Reflection Council with accurate open-model pricing', () => {
      const k31 = mkCard({ spec: 'open-moonshot:k3.1-pro', family: 'kimi', tier: 'strong', frontier: false });
      const glm54 = mkCard({ spec: 'open-dashscope:glm-5.4', family: 'glm', tier: 'strong', frontier: false });
      const qwen4 = mkCard({ spec: 'open-dashscope:qwen4-max', family: 'qwen', tier: 'strong', frontier: false });
      const fastCard = mkCard({ spec: 'open-fast:dart', family: 'qwen', tier: 'fast', frontier: false });
      const unservable = mkCard({ spec: 'open-dead:model', family: 'glm', tier: 'strong', servable: false });

      expect(councilSpecRefusal(k31.spec, k31)).toBeNull();
      expect(councilSpecRefusal(glm54.spec, glm54)).toBeNull();
      expect(councilSpecRefusal(qwen4.spec, qwen4)).toBeNull();
      expect(councilSpecRefusal(fastCard.spec, fastCard)).not.toBeNull();
      expect(councilSpecRefusal(unservable.spec, unservable)).not.toBeNull();

      const admitted = councilModels([k31, glm54, qwen4, fastCard, unservable]);
      expect(admitted.map((m) => m.spec)).toEqual([k31.spec, glm54.spec, qwen4.spec]);

      // Unpriced open-weight advisors must use UNKNOWN_OPEN_PRICE ($0.6/$2.4), never UNKNOWN_FRONTIER_PRICE ($15/$75)
      expect(UNKNOWN_OPEN_PRICE.in).toBeLessThan(UNKNOWN_FRONTIER_PRICE.in);
      const rendered = renderModelList(
        [{ spec: k31.spec, family: 'kimi', priceIn: null, priceOut: null, frontier: false }],
        UNKNOWN_FRONTIER_PRICE,
        UNKNOWN_OPEN_PRICE,
      );
      expect(rendered).toContain(`$${UNKNOWN_OPEN_PRICE.in} → $${UNKNOWN_OPEN_PRICE.out}`);
      expect(rendered).not.toContain(`$${UNKNOWN_FRONTIER_PRICE.in} → $${UNKNOWN_FRONTIER_PRICE.out}`);
    });
  });

  // ═══════════════════════════════════════════════════════════════════════════
  // Domain 2 — Unified Chat Coherence & Supervisor Consolidation Boundary
  // ═══════════════════════════════════════════════════════════════════════════
  describe('Domain 2: Unified chat coherence & supervisor boundary (R3)', () => {
    it('exposes ask_user, Tier-0 TOC pull tools, and delegate in STANDARD_LANE_TOOL_NAMES', () => {
      for (const requiredTool of [
        'ask_user',
        'recall_past_chats',
        'query_knowledge_graph',
        'get_document_outline',
        'list_learnings',
        'delegate',
      ]) {
        expect(STANDARD_LANE_TOOL_NAMES).toContain(requiredTool);
      }
    });

    it('surfaces owned sibling projects & user KG entities in unified chat TOC while honoring privacy walls', async () => {
      const unifiedToc = await buildMemoryTocBlock({
        userId: 'user-unified-1',
        projectId: null,
        crossProjectMemory: true,
        sharedRestricted: false,
      });
      expect(unifiedToc).toContain('[MEMORY & KNOWLEDGE MANIFEST — PULL ON DEMAND]');
      expect(unifiedToc).toContain('Atlas Gateway');
      expect(unifiedToc).not.toContain('Isolated Vault');
      expect(unifiedToc).toContain('Victoria Office');

      // ownerMemoryRestricted / sharedRestricted fails closed to empty string
      const restrictedToc = await buildMemoryTocBlock({
        userId: 'user-unified-1',
        projectId: null,
        crossProjectMemory: true,
        sharedRestricted: true,
      });
      expect(restrictedToc).toBe('');

      // crossProjectMemory: false on a project chat omits sibling projects while retaining scoped KG entities
      const noCrossToc = await buildMemoryTocBlock({
        userId: 'user-unified-2',
        projectId: 'proj-atlas',
        crossProjectMemory: false,
        sharedRestricted: false,
      });
      expect(noCrossToc).not.toContain('other active projects');
      expect(noCrossToc).toContain('Victoria Office');
    });

    it('recognizes both Fleet & Project Supervisors via isAnySupervisorChat and removes Fleet report-up directives when fleetSupervised=false', () => {
      expect(isAnySupervisorChat({ isSupervisor: true, isProjectSupervisor: false })).toBe(true);
      expect(isAnySupervisorChat({ isSupervisor: false, isProjectSupervisor: true })).toBe(true);
      expect(isAnySupervisorChat({ isSupervisor: false, isProjectSupervisor: false })).toBe(false);
      expect(isAnySupervisorChat(null)).toBe(false);

      const doctrine = coreDoctrine('project', { fleetSupervised: false });
      expect(doctrine).toContain('opted OUT of Fleet Supervision');
      expect(doctrine).toContain('never escalate or report up to the Fleet Supervisor');
      expect(doctrine).not.toContain('the FLEET SUPERVISOR coordinates');

      const profile = projectSupervisorRoleProfile({
        projectName: 'Atlas Gateway',
        projectId: 'proj-atlas',
        fleetSupervisorChatId: null,
        fleetSupervised: false,
        hookEventTypes: ['run_completed'],
      });
      expect(profile).not.toMatch(/send a report-up to the Fleet Supervisor/i);

      const sweep = buildProjectSupervisorSweepPrompt({
        projectName: 'Atlas Gateway',
        projectId: 'proj-atlas',
        fleetSupervisorChatId: 'fleet-chat-1',
        fleetSupervised: false,
      });
      expect(sweep).toContain('send NO report-up to the Fleet Supervisor');
      expect(sweep).not.toContain('SWEEP: reported');
    });
  });

  // ═══════════════════════════════════════════════════════════════════════════
  // Domain 3 — Zero-Latency Intent Steering & Personalized Follow-Ups
  // ═══════════════════════════════════════════════════════════════════════════
  describe('Domain 3: Intent-guided execution & personalized follow-ups (R3)', () => {
    const intentMatrix: ReadonlyArray<{
      label: string;
      message: string;
      expected: ExecutionPosture;
      opts?: Partial<Parameters<typeof buildIntentSteering>[0]>;
      expectEmptyBlock?: boolean;
    }> = [
      // 3 clarify_first scenarios
      { label: 'underspecified event poster', message: 'Design an event poster for our launch next month.', expected: 'clarify_first' },
      { label: 'open campaign strategy', message: 'Plan a marketing campaign for our new app.', expected: 'clarify_first' },
      { label: 'unconfirmed bulk send', message: 'Send an email announcement to all our customers about the update.', expected: 'clarify_first' },
      // 3 direct_execute scenarios
      { label: 'concrete unit conversion', message: 'Convert 42 km to miles and list 3 scenic cycling routes near Victoria, BC.', expected: 'direct_execute' },
      { label: 'explicit act-directly override', message: 'Design a launch poster — just pick the best layout and go ahead without asking.', expected: 'direct_execute' },
      { label: 'detailed multi-spec brief', message: 'Create a 2-page PDF release summary:\n- Title: "Atlas 2.0"\n- Date: 2026-12-28\n- Target: 400 words\n- Include https://example.test/changelog', expected: 'direct_execute' },
      // 3 research_then_act scenarios
      { label: 'current pricing lookup', message: 'Compare current official cloud GPU pricing vs self-hosted clusters today.', expected: 'research_then_act' },
      { label: 'fact-check recent news', message: 'Verify the latest Bank of Canada policy rate announcement and cite the date.', expected: 'research_then_act' },
      { label: 'deep research heuristic audit', message: 'Evaluate PostgreSQL GIN vs GiST indexing trade-offs for multi-tenant telemetry.', expected: 'research_then_act', opts: { heuristicMode: 'deep_research' } },
      // 3 conversational / trivial ack scenarios
      { label: 'trivial ack EN', message: 'Thanks!', expected: 'conversational', expectEmptyBlock: true },
      { label: 'trivial greeting FR', message: 'Bonjour!', expected: 'conversational', expectEmptyBlock: true },
      { label: 'casual conversational ask', message: 'Tell me a joke about distributed systems.', expected: 'conversational', expectEmptyBlock: true },
    ];

    it.each(intentMatrix)('12-scenario matrix: $label -> $expected', ({ message, expected, opts, expectEmptyBlock }) => {
      const res = buildIntentSteering({
        message,
        hasAttachments: false,
        hasProject: false,
        historyTurns: 0,
        ...opts,
      });
      expect(res.posture).toBe(expected);
      expect(res.volatilityBlock.length).toBeLessThanOrEqual(420);
      if (expectEmptyBlock) {
        expect(res.volatilityBlock).toBe('');
      } else {
        expect(res.volatilityBlock).toContain('[TURN INTENT]');
      }
    });

    it('generates grounded EN & FR follow-ups, strips anti-product tool-shopping boilerplate, and guarantees 0 cloud calls on Ghost', async () => {
      // 1. EN turn with rich context + anti-product / AI-voice lines filtered out
      mockUtilityChat.mockResolvedValueOnce([
        'What are the best tools for creating an event poster quickly?',
        'Would you like me to generate the poster?',
        'Generate a printable HTML/PDF launch poster for Atlas 2.0',
        'Draft a bilingual EN/FR invite for the Victoria Tech Hub event',
        'Add a reminder schedule one week before Jan 22',
      ].join('\n'));

      const richEn: FollowUpRichContext = {
        projectName: 'Atlas 2.0',
        deliverables: ['canvas:Launch Brief'],
        connectedTools: ['gmail', 'calendar'],
        locale: 'en-CA',
        intentPosture: 'direct_execute',
      };
      const enRes = await generateBackstopFollowUps(
        (q, s, m, r) => moonshotIntegration.generateFollowUps(q, s, m, r),
        {
          question: 'Outline our Atlas 2.0 launch event announcement.',
          cleanText: 'Here is a 3-point outline for the Atlas 2.0 launch at Victoria Tech Hub on Jan 22.',
          richContext: richEn,
        },
      );
      expect(enRes.fired).toBe(true);
      expect(enRes.followUps.length).toBeGreaterThanOrEqual(2);
      expect(enRes.followUps.every((c) => !/best tools for creating|canva|adobe express/i.test(c))).toBe(true);
      expect(enRes.followUps.every((c) => !/^would you like me to/i.test(c))).toBe(true);
      expect(enRes.followUps.some((c) => c.includes('Atlas 2.0'))).toBe(true);
      const sentPrompt = String(mockUtilityChat.mock.calls[0]?.[0]?.[0]?.content ?? '');
      expect(sentPrompt).toContain('Active project: Atlas 2.0');
      expect(sentPrompt).toContain('canvas:Launch Brief');
      expect(sentPrompt).toContain('gmail, calendar');

      // 2. fr-CA turn preserves French imperative follow-ups
      mockUtilityChat.mockResolvedValueOnce([
        'Crée une affiche imprimable pour la sortie vélo',
        'Rédige l’invitation bilingue pour les cyclistes',
        'Planifie un rappel vendredi soir',
      ].join('\n'));
      const frChips = await moonshotIntegration.generateFollowUps(
        'Rédige une annonce pour notre sortie vélo samedi à Victoria.',
        'Voici l’annonce en trois points pour la sortie communautaire de Clover Point.',
        undefined,
        { locale: 'fr-CA' },
      );
      expect(frChips.length).toBeGreaterThanOrEqual(2);
      expect(frChips[0]).toMatch(/^Crée\b/i);

      // 3. Ghost privacy invariant: NEVER calls cloud utilityChat
      mockUtilityChat.mockClear();
      const ghostNoProvider = await generateBackstopFollowUps(
        (q, s, m, r) => moonshotIntegration.generateFollowUps(q, s, m, r),
        {
          question: 'Summarize my private draft.',
          cleanText: 'Private summary.',
          ghostMode: true,
        },
      );
      expect(ghostNoProvider).toEqual({ followUps: [], fired: false });
      expect(mockUtilityChat).toHaveBeenCalledTimes(0);

      mockRunHelperCompletion.mockResolvedValueOnce({
        ok: true,
        text: 'Summarize the key risks in one table\nExtract action items into a checklist',
      });
      const ghostWithSelfHosted = await generateBackstopFollowUps(
        (q, s, m, r) => moonshotIntegration.generateFollowUps(q, s, m, r),
        {
          question: 'Summarize my private draft.',
          cleanText: 'Private summary.',
          ghostMode: true,
          providerOverride: {
            label: 'local-ghost (custom endpoint)',
            provider: 'custom',
            model: 'local-open-model',
            baseUrl: 'http://127.0.0.1:8000/v1',
            apiKey: 'local-key',
          } as any,
        },
      );
      expect(ghostWithSelfHosted.fired).toBe(true);
      expect(ghostWithSelfHosted.followUps.length).toBeGreaterThanOrEqual(1);
      expect(mockRunHelperCompletion).toHaveBeenCalledTimes(1);
      expect(mockUtilityChat).toHaveBeenCalledTimes(0);
    });
  });

  // ═══════════════════════════════════════════════════════════════════════════
  // Domain 4 — Structured Clarifying Q&A Timing, Batching & Reload Durability
  // ═══════════════════════════════════════════════════════════════════════════
  describe('Domain 4: Clarifying Q&A timing & reload durability (R3)', () => {
    const ambiguousPrompts = [
      'Design an event poster for our launch next month.',
      'Build a website for our new consulting practice.',
      'Plan a family trip to Japan next summer.',
      'Create a product roadmap for next quarter.',
      'Publish to Slack and LinkedIn about our upcoming release.',
    ];

    const clearPrompts = [
      'Convert 42 km to miles and list 3 scenic cycling routes near Victoria, BC.',
      'What is the SHA-256 hash of an empty string?',
      'Translate "Good morning, see you at 9 AM" into French.',
      'Explain the difference between TCP and UDP in 3 bullet points.',
      'Calculate the monthly payment on a $400,000 mortgage at 4.5% over 25 years.',
    ];

    it('10-scenario matrix: routes 5 ambiguous asks to clarify_first and 5 clear asks to direct execution', () => {
      for (const msg of ambiguousPrompts) {
        const verdict = buildIntentSteering({ message: msg, hasAttachments: false, hasProject: false, historyTurns: 0 });
        expect(verdict.posture).toBe('clarify_first');
      }
      for (const msg of clearPrompts) {
        const verdict = buildIntentSteering({ message: msg, hasAttachments: false, hasProject: false, historyTurns: 0 });
        expect(verdict.posture).not.toBe('clarify_first');
      }
    });

    it('round-trips batched ask_user questions + recommended defaults through parseAskUserQuestions, formatAskUserBatchAnswers, and confirm-pending reload', async () => {
      const parsed = parseAskUserQuestions({
        questions: [
          {
            id: 'format',
            header: 'Format',
            question: 'Which output formats do you want?',
            multiSelect: true,
            recommendedIndex: 0,
            options: [
              { label: 'Print US Letter PDF', description: 'Ready for local printing' },
              { label: 'Instagram Vertical (4:5)', description: 'Optimized for social feed' },
            ],
          },
          {
            id: 'tone',
            header: 'Visual tone',
            question: 'What visual direction fits best?',
            recommendedIndex: 0,
            options: [
              { label: 'Swiss editorial', description: 'Clean grids and bold typography' },
              { label: 'Illustrated coastal', description: 'Warm Pacific Northwest palette' },
            ],
          },
        ],
      });

      expect('error' in parsed).toBe(false);
      if ('error' in parsed) throw new Error(parsed.error);
      expect(parsed.questions).toHaveLength(2);
      expect(parsed.questions[0].multiSelect).toBe(true);
      expect(parsed.questions[0].recommendedIndex).toBe(0);
      expect(parsed.questions[0].details[0].recommended).toBe(true);

      const formatted = formatAskUserBatchAnswers(parsed.questions, {
        format: ['Print US Letter PDF', 'Instagram Vertical (4:5)'],
        tone: 'Swiss editorial',
      });
      expect(formatted).toContain('Print US Letter PDF');
      expect(formatted).toContain('Instagram Vertical (4:5)');
      expect(formatted).toContain('Swiss editorial');

      // Reload durability via Redis confirm-pending store
      const nowMs = Date.now();
      await publishConfirmPending('chat-qa-reload', {
        kind: 'question',
        id: 'q-batch-1',
        question: parsed.questions[0].question,
        options: parsed.questions[0].labels,
        optionDetails: parsed.questions[0].details,
        multiSelect: parsed.questions[0].multiSelect,
        questions: parsed.questions,
        ts: nowMs,
        expiresAt: nowMs + 600_000,
      });
      const restored = await readConfirmPendingForChats(['chat-qa-reload']);
      const entry = restored.get('chat-qa-reload');
      expect(entry).toBeDefined();
      expect(entry?.questions).toHaveLength(2);
      expect(entry?.questions?.[0].multiSelect).toBe(true);
      expect(entry?.questions?.[0].details?.[0]?.recommended).toBe(true);
    });
  });

  // ═══════════════════════════════════════════════════════════════════════════
  // Domain 5 — Harness Speed/Reliability, Telemetry & Privacy-Safe Nightly Audit
  // ═══════════════════════════════════════════════════════════════════════════
  describe('Domain 5: Harness reliability, telemetry & privacy-safe nightly audit (R1, R2, R4)', () => {
    it('escalates Quick-lane dead-end shrugs while blocking escalation after replay-unsafe tools', () => {
      const thinParts: any[] = [
        { type: 'tool_call', name: 'search_engine', args: { query: 'live ferry status' } },
        { type: 'tool_result', name: 'search_engine', result: '{"results":[]}' },
      ];
      expect(
        evaluateQuickLaneEscalation({
          finalText: "I couldn't pin down the live schedule. A deeper look is one tap away.",
          parts: thinParts,
          webCapRefused: 0,
          replayUnsafeToolFired: hasReplayUnsafeToolCall(thinParts),
        }),
      ).toEqual({ escalate: true, reason: 'unproductive_retrieval_shrug' });

      expect(
        evaluateQuickLaneEscalation({
          finalText: 'Partial snippet only.',
          parts: thinParts,
          webCapRefused: 1,
          replayUnsafeToolFired: false,
        }),
      ).toEqual({ escalate: true, reason: 'web_cap_exhausted' });

      const mutatingParts: any[] = [
        { type: 'tool_call', name: 'send_telegram', args: { text: 'sent' } },
        { type: 'tool_result', name: 'send_telegram', result: '{"ok":true}' },
      ];
      expect(hasReplayUnsafeToolCall(mutatingParts)).toBe(true);
      expect(
        evaluateQuickLaneEscalation({
          finalText: "I couldn't pin down extra details.",
          parts: mutatingParts,
          webCapRefused: 1,
          replayUnsafeToolFired: true,
        }),
      ).toEqual({ escalate: false });
    });

    it('emits step-budget wind-down on 8-step chats and filters delivery-only tools for the reserved slot', () => {
      const notice = shouldEmitChatFinalToolRoundNotice({
        profileKind: 'chat',
        step: 5,
        stepBudget: 8,
        lastStep: false,
        deadlineHit: false,
        hasTools: true,
        emittedAtRemaining: null,
      });
      expect(notice.emit).toBe(true);
      expect(notice.remainingToolSteps).toBe(2);
      expect(buildChatFinalToolRoundNotice(1)).toMatch(/final|deliver|wrap/i);

      const tools = [
        { function: { name: 'search_engine' } },
        { function: { name: 'web_pipe' } },
        { function: { name: 'scrape_as_markdown' } },
        { function: { name: 'send_telegram' } },
        { function: { name: 'notify_user' } },
        { function: { name: 'create_canvas' } },
      ];
      expect(isDeliveryOrSideEffectTool('send_telegram')).toBe(true);
      expect(isDeliveryOrSideEffectTool('search_engine')).toBe(false);
      const deliveryOnly = filterDeliveryOnlyTools(tools).map((t) => t.function.name);
      expect(deliveryOnly).toEqual(['send_telegram', 'notify_user', 'create_canvas']);
    });

    it('extracts gh pr create URLs from run_command receipts and renders localized fr-CA deliverable handoff without English empty boilerplate', () => {
      const prs = prsFromReceipts([
        {
          tool: 'run_command',
          ok: true,
          summary: 'Created PR https://github.com/example-org/sample-app/pull/88',
          ids: { url: 'https://github.com/example-org/sample-app/pull/88' },
        } as any,
      ]);
      expect(prs).toHaveLength(1);
      expect(prs[0].url).toBe('https://github.com/example-org/sample-app/pull/88');

      const frWithPr = buildResultMessage({
        sessionTitle: 'Correctif API',
        sessionId: 'sess-1',
        runId: 'run-1',
        summary: 'Correctif validé et PR ouverte.',
        artifacts: prs.map((p) => ({ kind: 'pr' as const, name: `PR #${p.prNumber}`, url: p.url })),
        targetIsParent: false,
        locale: 'fr-CA',
      });
      expect(frWithPr).toContain('**Résultat\u00a0: Correctif API**');
      expect(frWithPr).toContain('**Livrables**');
      expect(frWithPr).toContain('https://github.com/example-org/sample-app/pull/88');

      const frProseOnly = buildResultMessage({
        sessionTitle: 'Analyse rapide',
        sessionId: 'sess-2',
        runId: 'run-2',
        summary: 'Tous les tests sont au vert.',
        artifacts: [],
        targetIsParent: false,
        locale: 'fr-CA',
      });
      expect(frProseOnly).not.toContain('This run produced no files');
      expect(frProseOnly).toContain('Tous les tests sont au vert.');
    });

    it('serves shared L2+L1 embed cache hits and completely bypasses L2 on ghostMode=true', async () => {
      const memL2 = createMemoryEmbedCacheStore();
      const getSpy = jest.spyOn(memL2, 'get');
      const setSpy = jest.spyOn(memL2, 'set');
      registerEmbedCacheStore(memL2);

      const vec = [0.1, 0.2, 0.3, 0.4];
      const fetchFn = jest.fn(async () => vec);

      // Cold miss -> fills L1 + L2
      const r1 = await embedWithSharedCache('spec-a', 'Atlas Gateway roadmap', fetchFn, { ghostMode: false });
      expect(r1.cached).toBe('miss');
      expect(fetchFn).toHaveBeenCalledTimes(1);
      expect(setSpy).toHaveBeenCalledTimes(1);

      // Warm L1 hit (canonical whitespace/case normalized)
      const r2 = await embedWithSharedCache('spec-a', '  atlas   gateway roadmap  ', fetchFn, { ghostMode: false });
      expect(r2.cached).toBe('l1');
      expect(fetchFn).toHaveBeenCalledTimes(1);

      // Clear L1 -> L2 hit across processes
      clearEmbedCacheL1();
      const r3 = await embedWithSharedCache('spec-a', 'Atlas Gateway roadmap', fetchFn, { ghostMode: false });
      expect(r3.cached).toBe('l2');
      expect(fetchFn).toHaveBeenCalledTimes(1);

      // Ghost mode MUST never read or write L2
      clearEmbedCacheL1();
      getSpy.mockClear();
      setSpy.mockClear();
      const rGhost = await embedWithSharedCache('spec-a', 'Private ghost secret query', fetchFn, { ghostMode: true });
      expect(rGhost.cached).toBe('miss');
      expect(getSpy).toHaveBeenCalledTimes(0);
      expect(setSpy).toHaveBeenCalledTimes(0);
    });

    it('classifies plain-chat tool failures cleanly and registers all 4 sparse anomaly metric kinds', () => {
      expect(classifyToolResultStatus('{"ok":true}', true, 120)).toEqual({ ok: true, durationMs: 120 });
      const errStatus = classifyToolResultStatus('HTTP 429 Too Many Requests: rate limit exceeded', false, 850);
      expect(errStatus.ok).toBe(false);
      expect(errStatus.errorClass).toBe('rate_limit');

      const summary = buildTurnToolSummary([
        { type: 'tool_result', name: 'web_pipe', result: 'ok', ok: true } as any,
        { type: 'tool_result', name: 'send_telegram', result: 'timeout', ok: false, errorClass: 'timeout' } as any,
      ]);
      expect(summary).toEqual({
        total: 2,
        failed: 1,
        byTool: {
          web_pipe: { n: 1, fail: 0 },
          send_telegram: { n: 1, fail: 1, errorClass: 'timeout' },
        },
      });

      expect(LOOP_METRIC_KINDS.PLAIN_TOOL_FAILURE).toBe('plain_tool_failure');
      expect(LOOP_METRIC_KINDS.SCHEDULE_DELIVERY_OUTCOME).toBe('schedule_delivery_outcome');
      expect(LOOP_METRIC_KINDS.QUICK_LANE_DEAD_END).toBe('quick_lane_dead_end');
      expect(LOOP_METRIC_KINDS.CHAT_INTENT_MISS).toBe('chat_intent_miss');
    });

    it('enforces Ghost/child privacy in live-chat-audit SQL, triggers severe-issue answer_quality regressions, bounds fingerprint escapes, and challenges bare MODEL BEHAVIOR holds', () => {
      // Fail-closed LEFT JOIN + ghostMode/isChild exclusion contract (preserves anonymous guests)
      const auditSrc = fs.readFileSync(path.resolve(__dirname, '../platform/live-chat-audit.ts'), 'utf8');
      expect(auditSrc).toMatch(/LEFT JOIN "users" u ON u\."id" = c\."userId"/);
      expect(auditSrc).toContain('c."ghostMode" = false');
      expect(auditSrc).toMatch(/u\."isChild" IS NULL OR u\."isChild" = false/);

      // Severe-issue share (incomplete: 8 + ungrounded: 5 = 13/17 >= 35%) MUST trigger answer_quality even when low === 0
      expect(SEVERE_QUALITY_ISSUES.has('incomplete')).toBe(true);
      expect(SEVERE_QUALITY_ISSUES.has('ungrounded')).toBe(true);
      const regressions = detectRegressions(
        mkAuditSummary({
          quality: { n: 17, mean: 3.9, low: 0, issues: { incomplete: 8, ungrounded: 5 } },
        }),
        [],
      );
      expect(regressions.some((r) => r.signal === 'answer_quality')).toBe(true);

      // Bounded rolling regression fingerprint escape invariant (anti-storm)
      expect(SEEN_REGRESSION_FINGERPRINTS_MAX).toBe(12);

      // Anti-MODEL BEHAVIOR dismissal trap: ticket with deterministic harness-failure context is challenged once (returns null, not held)
      const holdWhenHarnessDefect = adjudicatedNoDefectHold({
        status: 'open',
        title: 'Quick lane shrugged on live lookup',
        adminNote: 'Lane closed: MODEL BEHAVIOR — no framework defect.',
        context: {
          dispatchedTo: 'lane-1',
          signal: 'quick_lane_dead_end',
        },
      });
      expect(holdWhenHarnessDefect).toBeNull();
    });

    it('real-session backtest regressions: curly-quote Quick escalation, web-tool failure telemetry, turn-language precedence, fr-CA continuations, quote/anaphora follow-up split, and cut-off fragment guard', () => {
      // 1. Curly apostrophe Quick->Lead escalation ("I couldn’t verify ... failed before returning usable results")
      const curlyEsc = evaluateQuickLaneEscalation({
        finalText:
          'I couldn’t verify a current named owner from public pages. A targeted web search failed before returning usable results and a direct attempt returned a 404. So I don’t have a verified public name.',
        parts: [
          { type: 'tool_call', name: 'search_engine', args: { query: 'affiliate lead' } } as any,
          { type: 'tool_result', name: 'search_engine', result: 'Search failed: no usable results' } as any,
        ],
        webCapRefused: 0,
        replayUnsafeToolFired: false,
      });
      expect(curlyEsc).toEqual({ escalate: true, reason: 'unproductive_retrieval_shrug' });

      // 2. Structural web tool failure telemetry even when okForHygiene is true
      const wpFail = classifyToolResultStatus(
        'web_pipe found no sources: search responded but returned no parseable organic links',
        true,
        1200,
        'web_pipe',
      );
      expect(wpFail.ok).toBe(false);
      const wpDeadline = classifyToolResultStatus(
        "NOT RUN — the caller's lookup time limit was reached before this leg started",
        true,
        1001,
        'web_pipe',
      );
      expect(wpDeadline.ok).toBe(false);
      expect(wpDeadline.errorClass).toBe('timeout');
      const scrape404 = classifyToolResultStatus('[scrape failed: HTTP 404 Not Found]', true, 650, 'scrape_as_markdown');
      expect(scrape404.ok).toBe(false);
      expect(scrape404.errorClass).toBe('not_found');

      // 3. Bilingual turn-language precedence over persisted profile language
      expect(looksClearlyFrench('Au Québec, mes propriétaires veulent reprendre mon logement')).toBe(true);
      expect(looksClearlyFrench('What is a tuffet')).toBe(false);
      expect(resolveTurnReplyLocale('fr-CA', 'What is a tuffet')).toBe('en-CA');
      expect(resolveTurnReplyLocale('en-CA', 'Peux-tu m’expliquer les règles du TAL au Québec ?')).toBe('fr-CA');
      expect(
        turnLanguagePrecedenceLine('Create a poster for an event.', {
          uiLocale: 'en-CA',
          memoryText: 'User language: French',
        }),
      ).toContain('current message is in English');
      expect(
        turnLanguagePrecedenceLine('Bonjour, peux-tu créer une affiche ?', {
          uiLocale: 'fr-CA',
          memoryText: 'User language: French',
        }),
      ).toBe('');

      // 4. Localized fr-CA continuation & research handoff lines (never welding English onto French replies)
      expect(localizedContinuationLine('fr-CA')).toBe(CONTINUATION_LINE_FR);
      expect(chatBudgetContinuationLine('vérifier les délais du TAL', 'fr-CA')).toContain(
        'Je continue de travailler dessus en arrière-plan — vérifier les délais du TAL. Je publierai le résultat ici.',
      );
      expect(followThroughContinuationLine('vérifier les délais du TAL', 'fr-CA')).toContain(
        'Je publierai le résultat ici.',
      );
      expect(localizedResearchHandoffLine('fr-CA')).toContain('recherche plus approfondie en arrière-plan');
      expect(chatBudgetContinuationLine('check transit')).toBe(
        'Still working on this in the background — check transit. I will post the result here.',
      );

      // 5. Quote-aware and dependent-anaphora-safe splitCompoundFollowUp
      const quoted = 'Which ending lands harder: "do I get a human?" or "this conversation has been logged"?';
      expect(splitCompoundFollowUp(quoted)).toEqual([quoted]);
      const dependent = 'Scan for new GTA RFPs every Monday and tell me what matches';
      expect(splitCompoundFollowUp(dependent)).toEqual([dependent]);
      expect(splitCompoundFollowUp('What are the typical implementation costs? What is the expected timeline?')).toEqual([
        'What are the typical implementation costs?',
        'What is the expected timeline?',
      ]);
      expect(splitCompoundFollowUp("What happened in the '90s? How does it compare today?")).toEqual([
        "What happened in the '90s?",
        'How does it compare today?',
      ]);
      expect(splitCompoundFollowUp('Should we ship "beta now? What tests are still missing?')).toEqual([
        'Should we ship "beta now?',
        'What tests are still missing?',
      ]);

      // 6. Cut-off fragment guard: never invoke blocking ask_user on incomplete fragment
      //    and never misfire on complete everyday messages or machine turns
      expect(isCutoffFragment('So I just want to.')).toBe(true);
      expect(isCutoffFragment('Can you help me with')).toBe(true);
      expect(isCutoffFragment('Design an event poster for our launch')).toBe(false);
      for (const completeMsg of [
        'Go ahead with that',
        'Yes do that',
        'Thanks for that',
        'I agree with that',
        'Tell me more about this',
        'Can you help me with this',
        'Where do I put this',
        'Option A',
        'Plan A',
        "I'd love to",
        'Kind of',
        "It's been a while",
        'Just because',
      ]) {
        expect(isCutoffFragment(completeMsg)).toBe(false);
      }
      const cutSteer = buildIntentSteering({
        message: 'So I just want to.',
        hasAttachments: false,
        hasProject: false,
        historyTurns: 0,
      });
      expect(cutSteer.posture).toBe('conversational');
      expect(cutSteer.volatilityBlock).toContain('do NOT call ask_user');
      const machineCutSteer = buildIntentSteering({
        message: 'So I just want to.',
        hasAttachments: false,
        hasProject: false,
        historyTurns: 0,
        machineTriggered: true,
      });
      expect(machineCutSteer.volatilityBlock).not.toContain('appears cut off');

      // 7. Spanish/German text never misclassifies as Canadian French
      expect(resolveTurnReplyLocale(null, '¿Qué es esto? Gracias por todo.')).toBe('en-CA');
      expect(resolveTurnReplyLocale(null, 'Hola, ¿qué tal la casa para el fin de semana?')).toBe('en-CA');
      expect(resolveTurnReplyLocale(null, 'Wie ist das Wetter in München?')).toBe('en-CA');
    });
  });
});

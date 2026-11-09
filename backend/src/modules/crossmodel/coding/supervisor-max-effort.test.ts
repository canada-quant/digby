/**
 * OWNER ASK 2026-11-09 (fleet scope): the Fleet Supervisor and the Project
 * Supervisor must ALWAYS run at the maximum reasoning effort their SELECTED
 * model supports — primary seat, custom fallback, built-in fallback, human turn
 * or machine wake — and no decision-model / A-B / env knob may reduce them.
 *
 * Live evidence that opened this (Fleet Supervisor probes, 2026-11-09):
 * built-in `kimi-k3` on BOTH supervisor roles answered with
 * `callShape: reasoning_effort=omitted`; `wake_effort` was flipped act→off by
 * hand to stop a reduction, which is a settings write, not a safeguard. A
 * future config or rollout change could re-arm it.
 *
 * These tests pin the INVARIANT, not a particular knob: for every supervisor
 * seat the same provider-derived mapping is applied, and it WINS over any
 * reduction (`wake_effort` act 'high', CHAT_HUMAN_TURN_EFFORT 'high',
 * CHAT_LEAD_EFFORT_AB_SHARE cap, machine-firing cap). The ordinary-lane
 * negative control pins that nothing else changes.
 */

import {
  SUPERVISOR_MAX_EFFORT_ROLES,
  isSupervisorMaxEffortRole,
  mergeSupervisorMaxEffort,
  supervisorMaxEffortExtra,
} from './supervisor-max-effort';
import { resolveProvider, __resetReasoningEffortLatchForTests } from './coding-model';

// coding-model.ts pulls config/env at import time; the repo's suites in this
// directory mock the logger so a unit run does not need the full env.
jest.mock('../../../utils/logger', () => ({
  __esModule: true,
  default: { info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() },
}));

const BUILT_IN = (id: string) => resolveProvider(id as any);
const CUSTOM = (over: Partial<{ reasoningEffort: 'supported' | 'unsupported' | 'auto'; model: string }> = {}) => ({
  url: 'https://llm.example.test/v1/chat/completions',
  model: over.model ?? 'api-optimize-zai-glm-5.3',
  label: 'llm-exampleorg (custom endpoint)',
  extra: { reasoning_effort: 'max', max_tokens: 131072 },
  reasoningEffort: over.reasoningEffort ?? ('auto' as const),
});

describe('supervisor MAX-REASONING invariant — role recognition', () => {
  it('names exactly the two supervisor seats', () => {
    expect([...SUPERVISOR_MAX_EFFORT_ROLES].sort()).toEqual(['project_supervisor', 'supervisor']);
  });

  it.each(['supervisor', 'project_supervisor'])('honours %s', (role) => {
    expect(isSupervisorMaxEffortRole(role)).toBe(true);
  });

  // NEGATIVE CONTROL: every other chat/agent seat keeps today's behaviour.
  it.each(['chat_orchestrator', 'chat_quick', 'coding_default', 'double_checker', 'helper', '', undefined, null])(
    'does NOT claim %p (ordinary lane, unchanged)',
    (role) => {
      expect(isSupervisorMaxEffortRole(role as any)).toBe(false);
    },
  );
});

describe('supervisor MAX-REASONING invariant — highest SUPPORTED setting per model', () => {
  it('built-in glm-5.3 asks for max explicitly (vendor: low|high|max)', () => {
    expect(supervisorMaxEffortExtra(BUILT_IN('glm-5.3'))).toEqual({ reasoning_effort: 'max' });
  });

  it('built-in deepseek-flash asks for max explicitly (owner 2026-09-03)', () => {
    expect(supervisorMaxEffortExtra(BUILT_IN('deepseek-flash'))).toEqual({ reasoning_effort: 'max' });
  });

  // THE REGRESSION THE OWNER OBSERVED: kimi-k3's entry omits the param and
  // leans on the server default, so `callShape` read 'omitted'. It accepts
  // low|high|max (platform.kimi.ai, verified 2026-09-20) — ask for max.
  it('built-in kimi-k3 asks for max explicitly instead of omitting it', () => {
    expect(supervisorMaxEffortExtra(BUILT_IN('kimi-k3'))).toEqual({ reasoning_effort: 'max' });
  });

  // qwen3.6-27b has NO documented reasoning_effort; its documented reasoning
  // switch is the DashScope thinking toggle. Highest supported = thinking ON.
  it('built-in qwen3.6-27b turns its documented thinking switch ON and never sends an unsupported param', () => {
    const extra = supervisorMaxEffortExtra(BUILT_IN('qwen3.6-27b'));
    expect(extra).toEqual({ enable_thinking: true });
    expect(extra).not.toHaveProperty('reasoning_effort');
  });

  it('a custom endpoint asks for max (the shape the run path already sends)', () => {
    expect(supervisorMaxEffortExtra(CUSTOM())).toEqual({ reasoning_effort: 'max' });
  });

  it("an endpoint the admin flagged 'unsupported' gets NO effort param (no unsupported-parameter guessing)", () => {
    expect(supervisorMaxEffortExtra(CUSTOM({ reasoningEffort: 'unsupported' }))).toEqual({});
  });

  // Capability-specific highest equivalent: a latch is the provider's own
  // answer to "what is the highest you accept".
  it.each([
    ['xhigh', 'xhigh'],
    ['high', 'high'],
    ['medium', 'medium'],
    ['low', 'low'],
  ] as const)('a latched %s is the highest supported and is asked for', (latch, want) => {
    expect(supervisorMaxEffortExtra(CUSTOM(), latch)).toEqual({ reasoning_effort: want });
  });

  it("a latched 'omit' sends nothing (the server does not know the parameter)", () => {
    expect(supervisorMaxEffortExtra(CUSTOM(), 'omit')).toEqual({});
  });

  it("a latched 'none' sends 'none' (effort cannot ride with tools at all)", () => {
    expect(supervisorMaxEffortExtra(CUSTOM(), 'none')).toEqual({ reasoning_effort: 'none' });
  });

  it('an unknown built-in gets no param rather than a guessed one', () => {
    expect(supervisorMaxEffortExtra({ model: 'mystery-1', label: 'Mystery direct', extra: {} } as any)).toEqual({});
  });
});

describe('supervisor MAX-REASONING invariant — it WINS over every reduction path', () => {
  it.each([
    ['wake_effort act / CHAT_HUMAN_TURN_EFFORT (high)', { reasoning_effort: 'high' }],
    ['CHAT_LEAD_EFFORT_AB_SHARE cap (high)', { reasoning_effort: 'high', max_tokens: 131072 }],
    ['medium', { reasoning_effort: 'medium' }],
    ['low + other extras', { reasoning_effort: 'low', thinking: { type: 'enabled' }, temperature: 0.6 }],
  ])('a supervision seat overrides a %s reduction back to max', (_label, reduced) => {
    const out = mergeSupervisorMaxEffort(reduced, BUILT_IN('glm-5.3'), 'supervisor');
    expect(out.reasoning_effort).toBe('max');
  });

  it('the override preserves the unrelated keys of the reduced extra', () => {
    const out = mergeSupervisorMaxEffort({ reasoning_effort: 'low', thinking: { type: 'enabled' }, temperature: 0.6 }, BUILT_IN('glm-5.3'), 'project_supervisor');
    expect(out).toEqual({ reasoning_effort: 'max', thinking: { type: 'enabled' }, temperature: 0.6 });
  });

  it('it holds for BOTH supervisor kinds on BOTH a primary and a fallback-shaped provider', () => {
    const primary = CUSTOM();
    const builtInFallback = BUILT_IN('glm-5.3');
    for (const role of ['supervisor', 'project_supervisor'] as const) {
      for (const p of [primary, builtInFallback]) {
        expect(mergeSupervisorMaxEffort({ reasoning_effort: 'high' }, p, role).reasoning_effort).toBe('max');
      }
    }
  });

  it('it also converts an OMITTED effort into an explicit max on kimi-k3 (the observed bug)', () => {
    expect(mergeSupervisorMaxEffort({}, BUILT_IN('kimi-k3'), 'supervisor')).toEqual({ reasoning_effort: 'max' });
  });

  it('the qwen thinking toggle is forced ON even if a fast-seat shape turned it off', () => {
    expect(mergeSupervisorMaxEffort({ enable_thinking: false, temperature: 0.5 }, BUILT_IN('qwen3.6-27b'), 'project_supervisor'))
      .toEqual({ enable_thinking: true, temperature: 0.5 });
  });

  it("an 'unsupported' endpoint is left exactly as it was (the invariant never invents a param)", () => {
    expect(mergeSupervisorMaxEffort({ max_tokens: 131072 }, CUSTOM({ reasoningEffort: 'unsupported' }), 'supervisor'))
      .toEqual({ max_tokens: 131072 });
  });

  // NEGATIVE CONTROL — an ordinary lane is byte-identical to today.
  it.each(['chat_orchestrator', 'coding_default', 'double_checker'] as const)('%s keeps its reduced effort untouched', (role) => {
    expect(mergeSupervisorMaxEffort({ reasoning_effort: 'high' }, BUILT_IN('glm-5.3'), role as any)).toEqual({ reasoning_effort: 'high' });
    expect(mergeSupervisorMaxEffort({}, BUILT_IN('kimi-k3'), role as any)).toEqual({});
  });
});

describe('supervisor MAX-REASONING invariant — wiring pins (the seams it must reach)', () => {
  const read = (rel: string) => require('fs').readFileSync(require('path').join(__dirname, rel), 'utf8');

  it('the chat agent flags EVERY supervisor chat and passes the flag onto the run', () => {
    const chat = read('../chat-agent/chat-agent.service.ts');
    // Derived from the shared isSupervisorChat predicate (both kinds) — never from
    // one role key or seat-key plumbing.
    expect(chat).toMatch(/supervisorMaxEffort:\s*isSupervisorChat/);
    // And the agent-loop input declares the flag.
    const agent = read('./agent.ts');
    expect(agent).toMatch(/supervisorMaxEffort\?:\s*boolean/);
    expect(agent).toMatch(/input\.supervisorMaxEffort\s*\?\?\s*input\.seatRole/);
  });

  it('the agent loop applies it to the resolved provider AND every fallback leg', () => {
    const src = read('./agent.ts');
    // Same single seam all eight fallback swap sites call.
    const body = src.slice(src.indexOf('const applyRunProviderExtras'), src.indexOf('applyRunProviderExtras(provider)'));
    expect(body).toContain('mergeSupervisorMaxEffort');
    // Applied AFTER the lower-only cap, so a cap can never win.
    expect(body.indexOf('capReasoningEffort')).toBeLessThan(body.indexOf('mergeSupervisorMaxEffort'));
  });

  it('every fallback swap site goes through that one seam', () => {
    const src = read('./agent.ts');
    const sites = src.match(/applyRunProviderExtras\(/g) ?? [];
    // 1 definition + 1 initial call + the failover legs (was 8 call sites).
    expect(sites.length).toBeGreaterThanOrEqual(8);
  });
});

beforeEach(() => __resetReasoningEffortLatchForTests());
import { humanTurnProviderExtra, effortProviderExtra } from './human-turn-effort';

describe('humanTurnProviderExtra — a human-typed turn answers at CHAT_HUMAN_TURN_EFFORT (owner 2026-09-22: 10-minute waits)', () => {
  afterEach(() => { delete process.env.CHAT_HUMAN_TURN_EFFORT; });
  it("built-in glm / deepseek seats get reasoning_effort 'high' on a human turn; machine turns keep the seat's 'max'", () => {
    expect(humanTurnProviderExtra('glm-5.3', false)).toEqual({ providerExtra: { reasoning_effort: 'high' } });
    expect(humanTurnProviderExtra('deepseek-flash', false)).toEqual({ providerExtra: { reasoning_effort: 'high' } });
    expect(humanTurnProviderExtra('glm-5.3', true)).toEqual({});
  });
  it('kimi-k3 and custom endpoints are never sent the param', () => {
    expect(humanTurnProviderExtra('kimi-k3', false)).toEqual({});
    expect(humanTurnProviderExtra('nebius-b300:glm-5.3', false)).toEqual({});
    expect(humanTurnProviderExtra('', false)).toEqual({});
  });
  it("CHAT_HUMAN_TURN_EFFORT=max restores everywhere-max; other valid values pass through; junk falls back to 'high'", () => {
    process.env.CHAT_HUMAN_TURN_EFFORT = 'max';
    expect(humanTurnProviderExtra('glm-5.3', false)).toEqual({});
    process.env.CHAT_HUMAN_TURN_EFFORT = 'medium';
    expect(humanTurnProviderExtra('glm-5.3', false)).toEqual({ providerExtra: { reasoning_effort: 'medium' } });
    process.env.CHAT_HUMAN_TURN_EFFORT = 'turbo';
    expect(humanTurnProviderExtra('glm-5.3', false)).toEqual({ providerExtra: { reasoning_effort: 'high' } });
  });
});

describe('effortProviderExtra — the shared model rule (N9 wake_effort act path reuses it)', () => {
  it("built-in glm / deepseek take the param; 'max' and null send nothing; kimi-k3 and custom endpoints never get it", () => {
    expect(effortProviderExtra('glm-5.3', 'high')).toEqual({ providerExtra: { reasoning_effort: 'high' } });
    expect(effortProviderExtra('deepseek-flash', 'medium')).toEqual({ providerExtra: { reasoning_effort: 'medium' } });
    expect(effortProviderExtra('glm-5.3', 'max')).toEqual({});
    expect(effortProviderExtra('glm-5.3', null)).toEqual({});
    expect(effortProviderExtra('kimi-k3', 'high')).toEqual({});
    expect(effortProviderExtra('nebius-b300:glm-5.3', 'high')).toEqual({});
  });
});

describe('lead-effort A/B arm (2026-10-04)', () => {
  const { leadEffortArm, leadEffortAbShare, stableUnit } = jest.requireActual('./human-turn-effort') as typeof import('./human-turn-effort');

  it('share: default 1 (graduated), blank / garbage = default 1, explicit overrides honoured and clamped 0..1', () => {
    expect(leadEffortAbShare({})).toBe(1);
    expect(leadEffortAbShare({ CHAT_LEAD_EFFORT_AB_SHARE: '' })).toBe(1);
    expect(leadEffortAbShare({ CHAT_LEAD_EFFORT_AB_SHARE: 'x' })).toBe(1);
    expect(leadEffortAbShare({ CHAT_LEAD_EFFORT_AB_SHARE: '0.5' })).toBe(0.5);
    expect(leadEffortAbShare({ CHAT_LEAD_EFFORT_AB_SHARE: '2' })).toBe(1);
    expect(leadEffortAbShare({ CHAT_LEAD_EFFORT_AB_SHARE: '-1' })).toBe(0);
  });

  it('default share (1) puts every eligible turn in high; explicit 0.5 splits stably per turn key', () => {
    const defaultArms = Array.from({ length: 200 }, (_, i) => leadEffortArm(`c:${i}`, {}));
    expect(defaultArms.every((a) => a === 'high')).toBe(true);
    expect(leadEffortArm('chat-1:123', { CHAT_LEAD_EFFORT_AB_SHARE: '0.5' }))
      .toBe(leadEffortArm('chat-1:123', { CHAT_LEAD_EFFORT_AB_SHARE: '0.5' }));
    const arms = Array.from({ length: 2000 }, (_, i) => leadEffortArm(`c:${i}`, { CHAT_LEAD_EFFORT_AB_SHARE: '0.5' }));
    const high = arms.filter((a) => a === 'high').length;
    expect(high).toBeGreaterThan(850);
    expect(high).toBeLessThan(1150);
    expect(stableUnit('x')).toBeGreaterThanOrEqual(0);
    expect(stableUnit('x')).toBeLessThan(1);
  });

  it('share 1 = every turn high, share 0 = every turn control; the kill switch = no arm', () => {
    expect(leadEffortArm('k', { CHAT_LEAD_EFFORT_AB_SHARE: '1' })).toBe('high');
    expect(leadEffortArm('k', { CHAT_LEAD_EFFORT_AB_SHARE: '0' })).toBe('max');
    expect(leadEffortArm('k', { CHAT_LEAD_EFFORT_AB_DISABLED: '1' })).toBeNull();
    expect(leadEffortArm('', {})).toBeNull();
  });
});

describe('lowStakesStandardEffortCap (2026-12-24 latency audit)', () => {
  const { lowStakesStandardEffortCap } = jest.requireActual('./human-turn-effort') as typeof import('./human-turn-effort');

  it('caps straightforward, low-stakes, single-step standard/quick turns to low', () => {
    expect(lowStakesStandardEffortCap({
      lane: 'standard',
      laneProbs: { quick: 0.25, standard: 0.70, checked: 0.03, research: 0.02 },
      stakes: 0.1, contested: 0.05, multiStep: 0.2,
    })).toBe('low');
    expect(lowStakesStandardEffortCap({
      lane: 'quick',
      laneProbs: { quick: 0.65, standard: 0.335, checked: 0.01, research: 0.005 },
      stakes: 0.05, contested: 0.01, multiStep: 0.35,
    })).toBe('low');
  });

  it('keeps full effort on checked/research lanes, high stakes, contested, multi-step, or missing traits', () => {
    const base = { lane: 'standard' as const, laneProbs: { quick: 0.2, standard: 0.75, checked: 0.03, research: 0.02 }, stakes: 0.1, contested: 0.05, multiStep: 0.2 };
    expect(lowStakesStandardEffortCap({ ...base, lane: 'checked' })).toBeNull();
    expect(lowStakesStandardEffortCap({ ...base, lane: 'research' })).toBeNull();
    expect(lowStakesStandardEffortCap({ ...base, stakes: 0.4 })).toBeNull();
    expect(lowStakesStandardEffortCap({ ...base, contested: 0.25 })).toBeNull();
    expect(lowStakesStandardEffortCap({ ...base, multiStep: 0.55 })).toBeNull();
    expect(lowStakesStandardEffortCap({ ...base, laneProbs: { quick: 0.1, standard: 0.7, checked: 0.15, research: 0.05 } })).toBeNull();
    expect(lowStakesStandardEffortCap({ ...base, multiStep: null })).toBeNull();
    expect(lowStakesStandardEffortCap(null)).toBeNull();
  });

  it('deterministicLowStakesEffortCap and resolveLowStakesEffortCap cover turn_plan-absent turns conservatively', () => {
    const { deterministicLowStakesEffortCap, resolveLowStakesEffortCap } = jest.requireActual('./human-turn-effort') as typeof import('./human-turn-effort');
    expect(deterministicLowStakesEffortCap({ message: 'Convert 42 km to miles' })).toBe('low');
    expect(deterministicLowStakesEffortCap({ message: 'What is the capital of Canada?' })).toBe('low');
    expect(deterministicLowStakesEffortCap({ message: 'Audit the database migration and refactor the auth layer' })).toBeNull();
    expect(deterministicLowStakesEffortCap({ message: 'Convert 42 km to miles', hasAttachments: true })).toBeNull();
    expect(deterministicLowStakesEffortCap({ message: 'Convert 42 km to miles', mode: 'deep_research' })).toBeNull();
    expect(deterministicLowStakesEffortCap({ message: 'First question? Second question?' })).toBeNull();
    expect(resolveLowStakesEffortCap(
      { lane: 'standard', laneProbs: { quick: 0.2, standard: 0.75 }, stakes: 0.8, contested: 0.05, multiStep: 0.1 },
      { message: 'Convert 42 km to miles' },
    )).toBeNull();
    expect(resolveLowStakesEffortCap(null, { message: 'Convert 42 km to miles' })).toBe('low');
  });
});

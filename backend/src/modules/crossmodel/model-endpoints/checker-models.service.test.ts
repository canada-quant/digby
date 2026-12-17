/**
 * Checker models pool resolver tests (2026-12-07):
 * Verifies pool precedence (checker -> colleague -> legacy double_checker + triple_checker),
 * open-only frontier filtering, servability & decision-model exclusions, lead exclusion,
 * distinct-family tagging/filtering, handle deduplication, forgiving handle resolution,
 * and non-vendor persona labels.
 */
import { catalogBySpec, type ModelCard } from './model-catalog';
import {
  selectCheckerCandidates,
  resolveCheckerHandle,
  formatCheckerRosterForLead,
  checkerCardKey,
  checkerPersonaLabel,
} from './checker-models.service';

const card = (spec: string, over: Partial<ModelCard> = {}): ModelCard => ({
  spec,
  name: spec,
  source: spec.includes(':') ? 'registry' : 'builtin',
  family: 'other',
  tier: 'standard',
  vision: false,
  contextChars: 256_000,
  maxTools: null,
  priceIn: 0.2,
  priceOut: 0.6,
  frontier: false,
  autoEligible: true,
  servable: true,
  thinkingOff: false,
  ...over,
});

const CATALOG = catalogBySpec([
  card('kimi-k3', { family: 'kimi', tier: 'strong', vision: true }),
  card('deepseek-flash', { family: 'deepseek', tier: 'strong', vision: true }),
  card('glm-5.3', { family: 'glm', tier: 'strong', vision: false }),
  card('exampleorg:qwen3.6-27b', { family: 'qwen', tier: 'fast', vision: false, thinkingOff: true }),
  card('exampleorg:kimi-k3-fast', { family: 'kimi', tier: 'fast', vision: true }),
  card('exampleorg:unservable-model', { family: 'llama', tier: 'standard', servable: false }),
  card('exampleorg:claude-opus', { family: 'claude', tier: 'strong', frontier: true, autoEligible: false }),
]);

describe('selectCheckerCandidates', () => {
  it('prefers the explicit checker pool over legacy colleague pool and legacy seats', () => {
    const out = selectCheckerCandidates({
      leadSpec: 'kimi-k3',
      pools: { checker: ['deepseek-flash', 'exampleorg:qwen3.6-27b'], colleague: ['glm-5.3'] },
      legacySeats: [{ spec: 'glm-5.3' }],
      catalog: CATALOG,
    });
    expect(out.map((c) => c.spec)).toEqual(['deepseek-flash', 'exampleorg:qwen3.6-27b']);
    expect(out.every((c) => c.distinctFamilyFromLead)).toBe(true);
    expect(out[0].vision).toBe(true);
    expect(out[1].tier).toBe('fast');
    expect(out[0].source).toBe('pool');
  });

  it('falls back to legacy colleague pool when checker pool is empty', () => {
    const out = selectCheckerCandidates({
      leadSpec: 'kimi-k3',
      pools: { checker: [], colleague: ['deepseek-flash', 'glm-5.3'] },
      legacySeats: [{ spec: 'exampleorg:qwen3.6-27b' }],
      catalog: CATALOG,
    });
    expect(out.map((c) => c.spec)).toEqual(['deepseek-flash', 'glm-5.3']);
    expect(out[0].source).toBe('colleague_pool');
  });

  it('falls back to legacy double_checker + triple_checker seats (preserving custom fallbacks) when both pools are empty', () => {
    const out = selectCheckerCandidates({
      leadSpec: 'kimi-k3',
      pools: { checker: [], colleague: [] },
      legacySeats: [
        { spec: 'deepseek-flash', fallback: 'exampleorg:qwen3.6-27b' },
        { spec: 'glm-5.3', fallback: null },
        { spec: 'deepseek-flash', fallback: 'ignored-dupe' },
      ],
      catalog: CATALOG,
    });
    expect(out.map((c) => ({ spec: c.spec, fallback: c.fallbackSpec, source: c.source }))).toEqual([
      { spec: 'deepseek-flash', fallback: 'exampleorg:qwen3.6-27b', source: 'seats' },
      { spec: 'glm-5.3', fallback: null, source: 'seats' },
    ]);
  });

  it('excludes the lead exact spec, unservable models, and frontier models under open_only', () => {
    const out = selectCheckerCandidates({
      leadSpec: 'kimi-k3',
      pools: { checker: ['kimi-k3', 'deepseek-flash', 'exampleorg:unservable-model', 'exampleorg:claude-opus', 'exampleorg:kimi-k3-fast'] },
      catalog: CATALOG,
      env: {},
    });
    expect(out.map((c) => c.spec)).toEqual(['deepseek-flash', 'exampleorg:kimi-k3-fast']);
    expect(out[0].distinctFamilyFromLead).toBe(true);
    expect(out[1].distinctFamilyFromLead).toBe(false);
  });

  it('respects distinctFamilyOnly=true by filtering out same-family candidates', () => {
    const out = selectCheckerCandidates({
      leadSpec: 'kimi-k3',
      pools: { checker: ['exampleorg:kimi-k3-fast', 'deepseek-flash', 'glm-5.3'] },
      catalog: CATALOG,
      distinctFamilyOnly: true,
    });
    expect(out.map((c) => c.spec)).toEqual(['deepseek-flash', 'glm-5.3']);
  });

  it('deduplicates colliding short handles with numeric suffixes', () => {
    const dupCatalog = catalogBySpec([
      card('ep1:my-model', { family: 'qwen' }),
      card('ep2:my-model', { family: 'qwen' }),
    ]);
    const out = selectCheckerCandidates({
      leadSpec: 'kimi-k3',
      pools: { checker: ['ep1:my-model', 'ep2:my-model'] },
      catalog: dupCatalog,
    });
    expect(out.map((c) => c.handle)).toEqual(['my-model', 'my-model-2']);
  });
});

describe('resolveCheckerHandle', () => {
  const candidates = selectCheckerCandidates({
    leadSpec: 'kimi-k3',
    pools: { checker: ['exampleorg:kimi-k3-fast', 'deepseek-flash', 'glm-5.3'] },
    catalog: CATALOG,
  });

  it('matches exact handle, exact spec, family, 1-based index, and legacy aliases', () => {
    expect(resolveCheckerHandle('deepseek-flash', candidates)?.spec).toBe('deepseek-flash');
    expect(resolveCheckerHandle('exampleorg:kimi-k3-fast', candidates)?.spec).toBe('exampleorg:kimi-k3-fast');
    expect(resolveCheckerHandle('glm', candidates)?.spec).toBe('glm-5.3');
    expect(resolveCheckerHandle('2', candidates)?.spec).toBe('deepseek-flash');
    expect(resolveCheckerHandle('double_checker', candidates)?.spec).toBe('exampleorg:kimi-k3-fast');
    expect(resolveCheckerHandle('triple_checker', candidates)?.spec).toBe('deepseek-flash');
    expect(resolveCheckerHandle('checker_3', candidates)?.spec).toBe('glm-5.3');
  });

  it('auto prefers distinctFamilyFromLead when requested and honors excludeSpecs', () => {
    const first = resolveCheckerHandle('auto', candidates, { preferDistinctFamily: true });
    expect(first?.spec).toBe('deepseek-flash');
    const second = resolveCheckerHandle('auto', candidates, {
      preferDistinctFamily: true,
      excludeSpecs: new Set(['deepseek-flash']),
    });
    expect(second?.spec).toBe('glm-5.3');
    const third = resolveCheckerHandle('auto', candidates, {
      preferDistinctFamily: true,
      excludeSpecs: new Set(['deepseek-flash', 'glm-5.3']),
    });
    // Strict distinct-family mode returns null when no distinct-family candidate remains.
    expect(third).toBeNull();
    // Scoped mode (preferDistinctFamily: false) still resolves the same-family model.
    const scoped = resolveCheckerHandle('auto', candidates, {
      preferDistinctFamily: false,
      excludeSpecs: new Set(['deepseek-flash', 'glm-5.3']),
    });
    expect(scoped?.spec).toBe('exampleorg:kimi-k3-fast');
  });

  it('returns null for unknown handles or when all candidates are excluded', () => {
    expect(resolveCheckerHandle('nonexistent-model', candidates)).toBeNull();
    expect(resolveCheckerHandle('auto', candidates, {
      excludeSpecs: new Set(candidates.map((c) => c.spec)),
    })).toBeNull();
  });
});

describe('formatting & non-vendor labels', () => {
  it('formats roster for the lead and emits non-vendor card keys/personas', () => {
    const candidates = selectCheckerCandidates({
      leadSpec: 'kimi-k3',
      pools: { checker: ['deepseek-flash', 'exampleorg:kimi-k3-fast'] },
      catalog: CATALOG,
    });
    const roster = formatCheckerRosterForLead(candidates);
    expect(roster).toContain('`deepseek-flash`');
    expect(roster).toContain('vision');
    expect(roster).toContain('same-family-as-lead');

    expect(checkerCardKey(0)).toBe('checker_1');
    expect(checkerCardKey(2)).toBe('checker_3');
    expect(checkerPersonaLabel(0, 'checker')).toBe('Checker 1');
    expect(checkerPersonaLabel(1, 'researcher')).toBe('Researcher 2');
  });
});

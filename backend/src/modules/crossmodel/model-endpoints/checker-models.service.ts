/**
 * Checker models — unified admin-selected pool of independent models that:
 *   1. Main Digby can autonomously consult mid-turn via `consult_checkers`
 *      (deciding whether to check, how many models to run, and which one(s));
 *   2. Dig deeper launches ALL of in parallel alongside Main Digby with full
 *      context and full research/read/compute tools.
 *
 * Replaces the hardcoded two-seat Double Checker / Triple Checker split while
 * staying 100% backwards-compatible with existing deployments:
 *   - Primary source: `auto-pools` `checker` list (Account -> Admin -> Endpoints
 *     -> Checker models).
 *   - Legacy fallback when `checker` is empty: any non-empty `colleague` pool,
 *     otherwise the resolved legacy `double_checker` + `triple_checker` seats
 *     (de-duplicated, keeping order).
 *
 * Pure selection helpers live alongside the async loader so every rule
 * (distinct-family enforcement, servability, frontier exclusion, handle
 * generation, fuzzy handle resolution) is unit-tested without I/O.
 */

import { shortModelName } from '../../digby/chat-agent/team-note';
import { frontierBlockedFromPick } from '../../digby/platform/model-pick';
import { catalogBySpec, listChatModelCatalog, modelFamily, modelTier, type ModelCard, type ModelTier } from './model-catalog';

export const CHECKER_MODELS_MAX = 6;

export interface CheckerModelCandidate {
  /** Stable short handle the lead passes to `consult_checkers` (e.g. 'deepseek-v4.1-flash', 'glm-5.3'). */
  handle: string;
  /** Canonical runtime model spec (built-in id or '<endpointLabel>:<modelId>'). */
  spec: string;
  /** Human/admin display name from the catalog (or spec when unlisted). */
  name: string;
  /** Model family ('deepseek', 'glm', 'kimi', 'qwen', 'minimax', ...). */
  family: string;
  /** Heuristic speed/strength tier. */
  tier: ModelTier;
  /** Whether the model natively sees attached images. */
  vision: boolean;
  /** Approximate transcript context budget in chars, if known. */
  contextChars: number | null;
  /** Whether thinking is explicitly turned off on this model. */
  thinkingOff: boolean;
  /** True when the candidate comes from a different model family than the lead. */
  distinctFamilyFromLead: boolean;
  /** Where the candidate came from ('pool' = Checker models list; 'colleague_pool' = legacy colleague pool; 'seats' = legacy seats). */
  source: 'pool' | 'colleague_pool' | 'seats';
  /** Optional legacy seat fallback (if the candidate originated from double_checker or triple_checker). */
  fallbackSpec?: string | null;
}

export interface SelectCheckerCandidatesInput {
  /** Stored pools from auto-pools config. */
  pools: { checker?: readonly string[]; colleague?: readonly string[] };
  /** Legacy resolved seats fallback (in priority order). */
  legacySeats?: ReadonlyArray<{ spec: string; fallback?: string | null }>;
  /** Live chat model catalog. */
  catalog: ReadonlyMap<string, ModelCard>;
  /** The lead model currently serving the turn. */
  leadSpec: string;
  /** Family resolver (defaults to catalog modelFamily). */
  familyOf?: (spec: string) => string;
  /** When true, only return models from a DIFFERENT family than the lead. */
  distinctFamilyOnly?: boolean;
  /** Maximum candidates to return (defaults to CHECKER_MODELS_MAX). */
  max?: number;
  /** When true, skip catalog-only servability filtering (caller performs live servability checks). */
  skipCatalogServability?: boolean;
  env?: Record<string, string | undefined>;
}

function sanitizeHandle(raw: string): string {
  const s = String(raw || '')
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9._-]+/g, '-')
    .replace(/^-+|-+$/g, '');
  return s || 'checker';
}

function uniqueHandle(spec: string, used: Set<string>): string {
  const base = sanitizeHandle(shortModelName(spec));
  if (!used.has(base)) {
    used.add(base);
    return base;
  }
  for (let i = 2; i < 99; i += 1) {
    const candidate = `${base}-${i}`;
    if (!used.has(candidate)) {
      used.add(candidate);
      return candidate;
    }
  }
  const fallback = `${base}-${used.size + 1}`;
  used.add(fallback);
  return fallback;
}

function normalizeSpecs(list: readonly string[] | undefined): string[] {
  const out: string[] = [];
  for (const raw of list ?? []) {
    const s = typeof raw === 'string' ? raw.trim() : '';
    if (s && !out.includes(s)) out.push(s);
  }
  return out;
}

/**
 * Resolve ordered checker candidates from the configured Checker models pool,
 * falling back to legacy colleague pool / legacy Double+Triple Checker seats.
 * Pure over its inputs.
 */
export function selectCheckerCandidates(input: SelectCheckerCandidatesInput): CheckerModelCandidate[] {
  const familyOf = input.familyOf ?? (typeof modelFamily === 'function' ? modelFamily : () => 'other');
  const env = input.env ?? process.env;
  const max = Math.max(1, input.max ?? CHECKER_MODELS_MAX);
  const leadSpec = String(input.leadSpec ?? '').trim();
  const leadFamily = leadSpec ? (input.catalog.get(leadSpec)?.family ?? familyOf(leadSpec)) : '';

  const fallbackBySpec = new Map<string, string>();
  const seatEntries: Array<{ spec: string; fallback?: string | null }> = [];
  for (const entry of (input.legacySeats ?? []) as ReadonlyArray<{ spec: string; fallback?: string | null }>) {
    const spec = String(entry?.spec ?? '').trim();
    if (!spec) continue;
    if (entry.fallback && String(entry.fallback).trim() && !fallbackBySpec.has(spec)) {
      fallbackBySpec.set(spec, String(entry.fallback).trim());
    }
    if (!seatEntries.some((e) => e.spec === spec)) seatEntries.push({ spec, fallback: entry.fallback ?? null });
  }

  const checkerPool = normalizeSpecs(input.pools.checker);
  const colleaguePool = normalizeSpecs(input.pools.colleague);
  const rawSources: Array<{ specs: string[]; source: CheckerModelCandidate['source'] }> = [];
  if (checkerPool.length > 0) {
    rawSources.push({ specs: checkerPool, source: 'pool' });
  } else if (colleaguePool.length > 0) {
    rawSources.push({ specs: colleaguePool, source: 'colleague_pool' });
  }
  // Always keep legacy seats as trailing fallback when pool entries are empty or all unservable/same-family.
  if (seatEntries.length > 0) {
    rawSources.push({ specs: seatEntries.map((s) => s.spec), source: 'seats' });
  }

  const filterList = (specs: string[], source: CheckerModelCandidate['source']): CheckerModelCandidate[] => {
    const usedHandles = new Set<string>();
    const seenSpecs = new Set<string>();
    const out: CheckerModelCandidate[] = [];
    for (const spec of specs) {
      if (!spec || spec === leadSpec || seenSpecs.has(spec)) continue;
      seenSpecs.add(spec);
      const card = input.catalog.get(spec);
      if (!input.skipCatalogServability && card && !card.servable && !fallbackBySpec.get(spec)) continue;
      // Pool entries obey the open-only frontier rule; explicit legacy seats are skipped only when frontier-blocked in pool mode.
      if (source !== 'seats' && frontierBlockedFromPick({ spec, frontier: card?.frontier }, env)) continue;
      const family = card?.family ?? familyOf(spec);
      if (family === 'decision') continue;
      const distinctFamilyFromLead = !leadFamily || family !== leadFamily;
      if (input.distinctFamilyOnly && !distinctFamilyFromLead) continue;
      out.push({
        handle: uniqueHandle(spec, usedHandles),
        spec,
        name: card?.name ?? spec,
        family,
        tier: card?.tier ?? (typeof modelTier === 'function' ? modelTier(spec) : 'standard'),
        vision: card?.vision === true,
        contextChars: card?.contextChars ?? null,
        thinkingOff: card?.thinkingOff === true,
        distinctFamilyFromLead,
        source,
        fallbackSpec: fallbackBySpec.get(spec) ?? null,
      });
      if (out.length >= max) break;
    }
    return out;
  };

  for (const src of rawSources) {
    const resolved = filterList(src.specs, src.source);
    if (resolved.length > 0) return resolved;
  }
  return [];
}

/**
 * Forgiving resolution of a model reference passed by the lead (handle, full
 * spec, case-insensitive family/model substring, 1-based index, or legacy
 * 'double_checker'/'triple_checker' aliases). Returns null when nothing matches.
 */
export function resolveCheckerHandle(
  query: string | undefined | null,
  candidates: readonly CheckerModelCandidate[],
  opts: { excludeSpecs?: ReadonlySet<string>; preferDistinctFamily?: boolean } = {},
): CheckerModelCandidate | null {
  const pool = candidates.filter((c) => !opts.excludeSpecs?.has(c.spec));
  if (pool.length === 0) return null;
  const preferred = opts.preferDistinctFamily ? pool.filter((c) => c.distinctFamilyFromLead) : pool;
  const effectivePool = preferred.length > 0 ? preferred : (opts.preferDistinctFamily ? [] : pool);
  if (effectivePool.length === 0) return null;

  const q = String(query ?? '').trim().toLowerCase();
  if (!q || q === 'auto' || q === 'any' || q === 'default') return effectivePool[0];

  // Legacy aliases map positionally onto the ordered pool.
  if (q === 'double_checker' || q === 'double checker' || q === 'checker_1' || q === 'peer_1' || q === '1') {
    return effectivePool[0] ?? null;
  }
  if (q === 'triple_checker' || q === 'triple checker' || q === 'checker_2' || q === 'peer_2' || q === '2') {
    return effectivePool[1] ?? effectivePool[0] ?? null;
  }
  const indexMatch = q.match(/^(?:checker_|peer_)?(\d+)$/);
  if (indexMatch) {
    const idx = Number(indexMatch[1]) - 1;
    if (idx >= 0 && idx < effectivePool.length) return effectivePool[idx];
  }

  // Exact handle or exact spec match first.
  const exact = effectivePool.find(
    (c) => c.handle.toLowerCase() === q || c.spec.toLowerCase() === q || c.name.toLowerCase() === q,
  );
  if (exact) return exact;

  // Family match (e.g. "deepseek", "glm", "qwen").
  const byFamily = effectivePool.find((c) => c.family.toLowerCase() === q);
  if (byFamily) return byFamily;

  // Substring match against handle / spec / name.
  const partial = effectivePool.find(
    (c) => c.handle.toLowerCase().includes(q) || c.spec.toLowerCase().includes(q) || c.name.toLowerCase().includes(q),
  );
  return partial ?? null;
}

/** Format a compact, capability-rich roster description for the lead model's tool schema & doctrine. Pure. */
export function formatCheckerRosterForLead(candidates: readonly CheckerModelCandidate[]): string {
  if (!candidates.length) return '(no checker models configured)';
  return candidates
    .map((c) => {
      const traits: string[] = [`family: ${c.family}`, c.tier];
      if (c.vision) traits.push('vision');
      if (c.thinkingOff) traits.push('fast/no-think');
      if (c.contextChars && c.contextChars >= 1_000_000) traits.push('long-ctx');
      if (!c.distinctFamilyFromLead) traits.push('same-family-as-lead: scoped only');
      return `- \`${c.handle}\` (${traits.join(', ')})`;
    })
    .join('\n');
}

/** Deterministic card key for a checker / research peer in metadata.models (e.g. 'checker_1', 'checker_2'). Pure. */
export function checkerCardKey(index: number): string {
  return `checker_${Math.max(1, Math.floor(index) + 1)}`;
}

/** Non-vendor user-facing persona label for status lines and How Digby Answered rows. Pure. */
export function checkerPersonaLabel(index: number, kind: 'checker' | 'researcher' = 'checker'): string {
  const n = Math.max(1, Math.floor(index) + 1);
  return kind === 'researcher' ? `Researcher ${n}` : `Checker ${n}`;
}

/**
 * Load the live configured checker models for a turn (never throws — falls back
 * to legacy seats on any catalog/store read failure).
 */
export async function resolveCheckerModels(opts: {
  leadSpec: string;
  distinctFamilyOnly?: boolean;
  max?: number;
  legacySeats?: ReadonlyArray<{ spec: string; fallback?: string | null }>;
  catalog?: readonly ModelCard[];
  /** Optional live servability probe (e.g. seatUnservableReason) — supersedes static catalog servability when provided. */
  unservable?: (spec: string) => Promise<string | null>;
  env?: Record<string, string | undefined>;
}): Promise<CheckerModelCandidate[]> {
  try {
    const { getAutoPoolsConfig } = await import('./auto-pools.service');
    const [config, cards, seats] = await Promise.all([
      getAutoPoolsConfig().catch(() => ({ pools: {} })),
      opts.catalog ? Promise.resolve(opts.catalog) : listChatModelCatalog().catch(() => [] as ModelCard[]),
      opts.legacySeats
        ? Promise.resolve(opts.legacySeats)
        : (async () => {
          const { resolveRoleModel, resolveRoleFallback } = await import('./model-roles.service');
          const [dc, tc, dcFb, tcFb] = await Promise.all([
            resolveRoleModel('double_checker').catch(() => ''),
            resolveRoleModel('triple_checker').catch(() => ''),
            resolveRoleFallback('double_checker').catch(() => ''),
            resolveRoleFallback('triple_checker').catch(() => ''),
          ]);
          return [
            ...(dc ? [{ spec: dc, fallback: dcFb || null }] : []),
            ...(tc ? [{ spec: tc, fallback: tcFb || null }] : []),
          ];
        })(),
    ]);
    const catalogMap = typeof catalogBySpec === 'function'
      ? catalogBySpec(cards)
      : new Map<string, ModelCard>((cards ?? []).map((c) => [c.spec, c]));
    const selected = selectCheckerCandidates({
      pools: config.pools,
      legacySeats: seats,
      catalog: catalogMap,
      leadSpec: opts.leadSpec,
      distinctFamilyOnly: opts.distinctFamilyOnly,
      max: opts.max,
      skipCatalogServability: typeof opts.unservable === 'function',
      env: opts.env,
    });
    if (typeof opts.unservable !== 'function' || selected.length === 0) return selected;
    const checks = await Promise.all(selected.map(async (c) => {
      const primaryBad = await opts.unservable!(c.spec).catch(() => 'probe failed');
      if (!primaryBad) return c;
      if (c.fallbackSpec) {
        const fbBad = await opts.unservable!(c.fallbackSpec).catch(() => 'probe failed');
        if (!fbBad) return c;
      }
      return null;
    }));
    return checks.filter((c): c is CheckerModelCandidate => c !== null);
  } catch {
    return [];
  }
}

/**
 * Procedural Learnings Service (Memory & Context Upgrade — Phase 2).
 *
 * Separates PROCEDURAL memory ("HOW to work well for this user/project/instance")
 * from semantic facts ("what is true") and episodic transcripts ("what happened").
 *
 * Scopes (inherited root→leaf into Tier-0 KV-cache-stable prompt prefix):
 *   - global  : instance-wide vetted playbooks & rules (admin-approved only)
 *   - user    : personal cross-project workflow conventions (owner-approved)
 *   - project : folder/project-specific rules, inherited down the folder tree
 *
 * Governance (living self-learning with fail-closed safety & instant rollback):
 *   - Lifecycle: proposed → approved | rejected | superseded
 *   - Untrusted until approved: `proposed` entries NEVER enter a prompt.
 *   - Personal (`user`) and folder (`project`) learnings from verified reviews,
 *     `/learn`, and cross-project dream promotions auto-approve immediately after
 *     secret-scan + `scanSkill` safety checks, while instance-wide `global`
 *     rules remain strictly admin-only.
 *   - Credential-shaped or scan-blocked text is refused via secret-scan + skill-scan.
 *   - Anti-resurrection: autonomous sources (`correction_auto`,
 *     `cross_project_promotion`) never re-add a rule the user explicitly
 *     rejected/undid, while explicit live user saves can intentionally override.
 *   - Supersession: approving a learning with the same normalized `key` marks
 *     the previous approved row `superseded` (history preserved, no drift).
 *   - Sleep-time cross-project promotion: when >=2 distinct projects owned by
 *     the same user share a recurring approved procedural rule (matching key or
 *     Jaccard similarity >= 0.55), automatically promotes it to `user` scope.
 *
 * Persistence: context-store (`['procedural-learnings', scopeType, scopeId]`,
 * one row per learning id so concurrent writes never race a shared blob).
 */

import * as crypto from 'crypto';
import prisma from '../../../config/database';
import logger from '../../../utils/logger';
import { storeDelete, storeGet, storePut, storeListNamespace } from './context-store';
import { filterCrossProjectEnabledIds } from './memory-access';
import { excludeUserSpaceWhere } from '../platform/user-space-policy';
import { stripPgUnsafe } from './text-utils';
import { redactInboundSecrets } from '../platform/secret-scan';
import {
  broadcastMemoryCacheInvalidation,
  registerMemoryCacheInvalidationListener,
} from './memory-cache-sync';

export type ProceduralScopeType = 'user' | 'project' | 'global';
export type ProceduralLearningStatus = 'proposed' | 'approved' | 'rejected' | 'superseded';
export type ProceduralLearningSource = 'user' | 'correction_auto' | 'cross_project_promotion' | 'tool';

export interface ProceduralLearning {
  id: string;
  scopeType: ProceduralScopeType;
  scopeId: string;
  key: string;
  trigger: string;
  rule: string;
  status: ProceduralLearningStatus;
  confidence: number;
  source: ProceduralLearningSource;
  sourceChatId: string | null;
  sourceProjectIds?: string[];
  hitCount: number;
  createdAt: string;
  updatedAt: string;
  reviewedAt: string | null;
}

export const PROCEDURAL_LIMITS = {
  maxPerScope: 60,
  maxApprovedInPromptPerScope: 12,
  maxPromptChars: 3_600,
  keyMaxChars: 64,
  triggerMaxChars: 160,
  ruleMaxChars: 360,
  promotionJaccardThreshold: 0.55,
} as const;

const CACHE_TTL_MS = 60_000;
const SCOPE_CACHE_MAX_ENTRIES = 500;
const HISTORICAL_CAP_PER_SCOPE = 120;
const scopeCache = new Map<string, { at: number; items: ProceduralLearning[] }>();

function setScopeCache(key: string, entry: { at: number; items: ProceduralLearning[] }): void {
  if (scopeCache.has(key)) scopeCache.delete(key);
  scopeCache.set(key, entry);
  while (scopeCache.size > SCOPE_CACHE_MAX_ENTRIES) {
    const oldest = scopeCache.keys().next().value;
    if (oldest === undefined) break;
    scopeCache.delete(oldest);
  }
}

function invalidateTocForScope(scopeType: ProceduralScopeType, scopeId: string): void {
  if (scopeType === 'user' && scopeId) {
    void import('./memory-toc.service')
      .then((m) => m.invalidateMemoryTocCacheForUser?.(scopeId))
      .catch(() => undefined);
  }
}

/** Bound historical superseded/rejected rows so oldest-first namespace reads never starve active rules. */
async function pruneHistoricalLearnings(scopeType: ProceduralScopeType, scopeId: string, items: ProceduralLearning[]): Promise<void> {
  const historical = items.filter((e) => e.status === 'superseded' || e.status === 'rejected');
  if (historical.length <= HISTORICAL_CAP_PER_SCOPE) return;
  const ordered = [
    ...historical.filter((e) => e.status === 'superseded').sort((a, b) => String(a.updatedAt || '').localeCompare(String(b.updatedAt || ''))),
    ...historical.filter((e) => e.status === 'rejected').sort((a, b) => String(a.updatedAt || '').localeCompare(String(b.updatedAt || ''))),
  ];
  const toDrop = ordered.slice(0, historical.length - HISTORICAL_CAP_PER_SCOPE);
  for (const row of toDrop) {
    await storeDelete(ns(scopeType, scopeId), row.id).catch(() => undefined);
  }
}

registerMemoryCacheInvalidationListener('learnings', (scopeKey) => {
  scopeCache.delete(scopeKey);
});

export function invalidateProceduralLearningsCacheForScope(scopeType: ProceduralScopeType, scopeId: string): void {
  if (!scopeId) return;
  const k = cacheKey(scopeType, scopeId);
  scopeCache.delete(k);
  broadcastMemoryCacheInvalidation('learnings', k);
}

export function clearProceduralLearningsCache(): void {
  scopeCache.clear();
}

function ns(scopeType: ProceduralScopeType, scopeId: string): string[] {
  return ['procedural-learnings', scopeType, scopeId];
}

function cacheKey(scopeType: ProceduralScopeType, scopeId: string): string {
  return `${scopeType}:${scopeId}`;
}

export function normalizeLearningKey(raw: string): string {
  const slug = String(raw || '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '_')
    .replace(/^_+|_+$/g, '')
    .slice(0, PROCEDURAL_LIMITS.keyMaxChars);
  return slug;
}

/** Clean and normalize learning text without length truncation (shared by length guards and sanitizer). */
export function measureCleanedLearningText(raw: string): string {
  return stripPgUnsafe(String(raw || ''))
    .replace(/```+/g, "'")
    .replace(/[\r\n\t]+/g, ' ')
    .replace(/\s{2,}/g, ' ')
    .trim();
}

function safeSurrogateSlice(text: string, maxChars: number): string {
  let end = Math.min(text.length, Math.max(0, maxChars));
  if (end > 0) {
    const code = text.charCodeAt(end - 1);
    if (code >= 0xd800 && code <= 0xdbff) end -= 1;
  }
  return text.slice(0, end);
}

/**
 * Neutralize line breaks, markdown fences, NUL bytes, and trailing lone UTF-16
 * surrogates. When text exceeds `maxChars`, trims cleanly at a sentence or word
 * boundary instead of chopping mid-word.
 */
export function sanitizeLearningText(raw: string, maxChars: number): string {
  const limit = Math.max(0, Math.floor(maxChars));
  if (limit === 0) return '';
  const cleaned = measureCleanedLearningText(raw);
  if (cleaned.length <= limit) return cleaned;
  if (limit < 24) return stripPgUnsafe(safeSurrogateSlice(cleaned, limit).trimEnd());

  const window = safeSurrogateSlice(cleaned, limit);
  const minSentenceIdx = Math.floor(limit * 0.65);
  for (let i = window.length - 1; i >= minSentenceIdx; i -= 1) {
    const ch = window[i];
    if ((ch === '.' || ch === ';' || ch === '!' || ch === '?') && (i === window.length - 1 || /\s/.test(window[i + 1]))) {
      return stripPgUnsafe(window.slice(0, i + 1).trimEnd());
    }
  }

  const budget = Math.max(1, limit - 1);
  const cut = safeSurrogateSlice(cleaned, budget);
  const lastSpace = cut.lastIndexOf(' ');
  if (lastSpace >= Math.floor(limit * 0.5)) {
    const base = cut.slice(0, lastSpace).replace(/[\s,;:\-—("'/`]+$/, '').trimEnd();
    if (base.length > 0 && base.length + 1 <= limit) {
      return stripPgUnsafe(`${base}…`);
    }
  }
  return stripPgUnsafe(`${safeSurrogateSlice(cleaned, budget).trimEnd()}…`);
}

/** Returns true if text carries credential/secret-shaped substrings that must never be persisted. */
export function learningContainsSecret(text: string): boolean {
  if (!text) return false;
  try {
    return redactInboundSecrets(text) !== text;
  } catch {
    return false;
  }
}

export async function listProceduralLearnings(
  scopeType: ProceduralScopeType,
  scopeId: string,
  opts: { status?: ProceduralLearningStatus | 'all'; bypassCache?: boolean } = {},
): Promise<ProceduralLearning[]> {
  if (!scopeId) return [];
  const ck = cacheKey(scopeType, scopeId);
  const now = Date.now();
  const cached = !opts.bypassCache ? scopeCache.get(ck) : undefined;
  let items: ProceduralLearning[];
  if (cached && now - cached.at < CACHE_TTL_MS) {
    items = cached.items;
  } else {
    const rows = await storeListNamespace<ProceduralLearning>(ns(scopeType, scopeId), { limit: 1000 }).catch(() => []);
    items = rows
      .map((r) => r.value)
      .filter((v): v is ProceduralLearning => !!v && typeof v.id === 'string' && typeof v.rule === 'string')
      .sort((a, b) => String(b.updatedAt || '').localeCompare(String(a.updatedAt || '')));
    setScopeCache(ck, { at: now, items });
  }
  if (!opts.status || opts.status === 'all') return items;
  return items.filter((it) => it.status === opts.status);
}

const LEARNING_STOPWORDS = new Set([
  'the', 'and', 'for', 'that', 'this', 'with', 'from', 'have', 'should', 'never', 'always',
  'before', 'after', 'only', 'into', 'than', 'then', 'your', 'their', 'about', 'other',
  'being', 'same', 'also', 'such', 'does', 'will', 'each', 'must', 'more', 'less', 'most',
  'some', 'very', 'just', 'make', 'sure', 'rule', 'runs', 'run', 'using', 'used', 'without',
  'instead', 'rather', 'whether', 'while', 'where', 'which', 'there', 'these', 'those',
  'they', 'them', 'been', 'were', 'what', 'over', 'under', 'until', 'unless', 'through',
  'during', 'because', 'still', 'first', 'second', 'already', 'current', 'when', 'not',
  'are', 'but', 'can', 'all', 'any', 'its', 'you', 'our', 'use', 'has', 'had', 'was', 'may',
]);

function normalizeContentToken(part: string): string {
  let s = part;
  if (s.length >= 6 && s.endsWith('ing')) {
    s = s.slice(0, -3);
    if (s.length >= 4 && s[s.length - 1] === s[s.length - 2]) s = s.slice(0, -1);
  } else if (s.length >= 5 && s.endsWith('ies')) {
    s = `${s.slice(0, -3)}y`;
  } else if (s.length >= 5 && s.endsWith('ed')) {
    s = s.slice(0, -2);
    if (s.length >= 4 && s[s.length - 1] === s[s.length - 2]) s = s.slice(0, -1);
  } else if (s.length >= 4 && s.endsWith('s') && !s.endsWith('ss')) {
    s = s.slice(0, -1);
  }
  if (s.length >= 5 && s.endsWith('e')) s = s.slice(0, -1);
  return s;
}

function contentTokenSet(text: string): Set<string> {
  const raw = String(text || '').toLowerCase().match(/[a-z0-9_./-]{3,}/g) || [];
  const out = new Set<string>();
  for (const token of raw) {
    for (const part of token.split(/[^a-z0-9]+/)) {
      if (part.length >= 3 && !LEARNING_STOPWORDS.has(part)) {
        const norm = normalizeContentToken(part);
        if (norm.length >= 3 && !LEARNING_STOPWORDS.has(norm)) out.add(norm);
      }
    }
  }
  return out;
}

function tokenOverlapStats(a: Set<string>, b: Set<string>): { jaccard: number; overlapMin: number; shared: number } {
  if (!a.size || !b.size) return { jaccard: 0, overlapMin: 0, shared: 0 };
  let shared = 0;
  for (const t of a) if (b.has(t)) shared++;
  return {
    jaccard: shared / (a.size + b.size - shared),
    overlapMin: shared / Math.min(a.size, b.size),
    shared,
  };
}

/**
 * Pure semantic near-duplicate detector for procedural learning proposals within
 * the same scope. Prevents background reviews with slightly reworded triggers/rules
 * from spawning duplicate rows or resurrecting recently rejected rules.
 */
export function isSemanticallyDuplicateLearning(
  a: { trigger: string; rule: string },
  b: { trigger: string; rule: string },
  mode: 'proposed' | 'approved' | 'rejected',
): boolean {
  const aRuleTokens = contentTokenSet(a.rule);
  const bRuleTokens = contentTokenSet(b.rule);
  const ruleStats = tokenOverlapStats(aRuleTokens, bRuleTokens);
  if (mode === 'rejected') {
    const minSize = Math.min(aRuleTokens.size, bRuleTokens.size);
    if (minSize >= 2 && minSize <= 4) {
      return ruleStats.shared >= 2 && ruleStats.overlapMin >= 0.8;
    }
    return ruleStats.shared >= 5 && (ruleStats.jaccard >= 0.55 || ruleStats.overlapMin >= 0.78);
  }
  if (mode === 'approved') {
    return ruleStats.shared >= 4 && (ruleStats.jaccard >= 0.48 || ruleStats.overlapMin >= 0.72);
  }
  if (ruleStats.shared >= 4 && (ruleStats.jaccard >= 0.38 || ruleStats.overlapMin >= 0.62)) {
    return true;
  }
  const combinedStats = tokenOverlapStats(
    contentTokenSet(`${a.trigger} ${a.rule}`),
    contentTokenSet(`${b.trigger} ${b.rule}`),
  );
  return combinedStats.shared >= 5 && (combinedStats.jaccard >= 0.38 || combinedStats.overlapMin >= 0.62);
}

export type UpsertLearningResult =
  | { ok: true; learning: ProceduralLearning; supersededId?: string; deduplicated?: boolean; replacedProposed?: boolean }
  | { ok: false; reason: 'invalid' | 'secret' | 'blocked' | 'cap_reached'; message: string };

/**
 * Propose or directly approve a procedural learning.
 * - `autoApprove: true` activates immediately for `user`/`project` scopes (and
 *   admin `global` saves) after fail-closed secret + `scanSkill` checks.
 *   Autonomous sources (`correction_auto`, `cross_project_promotion`) never
 *   auto-approve `global` scope and never resurrect user-rejected rules.
 * - Deduplicates identical normalized key + rule within the same scope.
 * - When approving, any prior approved learning with the same normalized `key` is marked `superseded`.
 */
export async function upsertProceduralLearning(input: {
  scopeType: ProceduralScopeType;
  scopeId: string;
  key?: string;
  trigger: string;
  rule: string;
  source: ProceduralLearningSource;
  sourceChatId?: string | null;
  sourceProjectIds?: string[];
  /** Optional acting user ID for cross-scope anti-resurrection checks on project-scoped writes. */
  actorUserId?: string | null;
  confidence?: number;
  autoApprove?: boolean;
}): Promise<UpsertLearningResult> {
  const rawTrigger = String(input.trigger ?? '');
  const rawRule = String(input.rule ?? '');
  const trigger = sanitizeLearningText(rawTrigger, PROCEDURAL_LIMITS.triggerMaxChars);
  const rule = sanitizeLearningText(rawRule, PROCEDURAL_LIMITS.ruleMaxChars);
  if (rule.length < 8) {
    return { ok: false, reason: 'invalid', message: 'Procedural learning rule must be at least 8 characters.' };
  }
  if (learningContainsSecret(`${rawTrigger} ${rawRule}`) || learningContainsSecret(`${trigger} ${rule}`)) {
    return { ok: false, reason: 'secret', message: 'Refused: text appears to contain a credential or secret.' };
  }
  const key = normalizeLearningKey(input.key || trigger || rule.slice(0, 48)) || `rule_${crypto.randomBytes(4).toString('hex')}`;
  const isAutonomousSource =
    input.source === 'correction_auto' || input.source === 'cross_project_promotion';
  // Instance-wide 'global' scope stays admin-only; autonomous loops never auto-approve global rules.
  const effectiveAutoApprove =
    Boolean(input.autoApprove) && !(input.scopeType === 'global' && isAutonomousSource);
  if (effectiveAutoApprove) {
    try {
      const { scanSkill, hasUnsafeAutoApproveFinding } = await import('../skills/skill-scan');
      // Scan RAW inputs before sanitizeLearningText strips hidden bidi/smuggling chars.
      const scan = scanSkill({ name: key, description: rawTrigger || key, body: rawRule });
      if (scan.verdict === 'block' || hasUnsafeAutoApproveFinding(scan)) {
        return {
          ok: false,
          reason: 'blocked',
          message: 'Refused: text triggered the safety scan (unsafe instructions, hidden control characters, or credentials).',
        };
      }
    } catch (scanErr: any) {
      return {
        ok: false,
        reason: 'blocked',
        message: `Refused: safety scan unavailable (${scanErr?.message || 'error'}).`,
      };
    }
  }
  const existing = await listProceduralLearnings(input.scopeType, input.scopeId, { bypassCache: true });

  // Dedupe: if an identical active/proposed learning already exists with same key & normalized rule, return it.
  const normRule = rule.toLowerCase();
  const dup = existing.find((e) => e.key === key && e.rule.toLowerCase() === normRule && (e.status === 'approved' || e.status === 'proposed'));
  if (dup) {
    if (effectiveAutoApprove && dup.status === 'proposed') {
      const approved = await setProceduralLearningStatus(input.scopeType, input.scopeId, dup.id, 'approved');
      if (approved.ok) return { ok: true, learning: approved.learning, supersededId: approved.supersededId };
    }
    return { ok: true, learning: dup, deduplicated: true };
  }
  // For non-autoApprove proposals AND autonomous auto-approved learnings
  // (correction_auto / cross_project_promotion), do not re-add rules already
  // covered by an active approved rule or previously rejected/undone by the user
  // (including cross-scope user rejections when writing to a project scope).
  // Explicit live user/tool autoApprove saves still override prior rejections.
  if (!effectiveAutoApprove || isAutonomousSource) {
    const semanticApprovedDup = existing.find(
      (e) =>
        e.status === 'approved' &&
        isSemanticallyDuplicateLearning({ trigger, rule }, { trigger: e.trigger, rule: e.rule }, 'approved'),
    );
    if (semanticApprovedDup) {
      return { ok: true, learning: semanticApprovedDup, deduplicated: true };
    }
    const rejectedPool: ProceduralLearning[] = existing.filter((e) => e.status === 'rejected');
    if (input.scopeType === 'project' && input.actorUserId) {
      const userRejected = await listProceduralLearnings('user', input.actorUserId, { status: 'rejected', bypassCache: true }).catch(() => []);
      if (userRejected.length) rejectedPool.push(...userRejected);
    }
    const rejectedDup = rejectedPool.find(
      (e) =>
        e.rule.toLowerCase() === normRule ||
        (input.source === 'cross_project_promotion' && e.key === key) ||
        isSemanticallyDuplicateLearning({ trigger, rule }, { trigger: e.trigger, rule: e.rule }, 'rejected'),
    );
    if (rejectedDup) {
      return { ok: true, learning: rejectedDup, deduplicated: true };
    }
  }

  const nowIso = new Date().toISOString();
  const status: ProceduralLearningStatus = effectiveAutoApprove ? 'approved' : 'proposed';

  if (status === 'proposed') {
    const existingProposed = existing.filter(
      (e) =>
        e.status === 'proposed' &&
        (e.key === key || isSemanticallyDuplicateLearning({ trigger, rule }, { trigger: e.trigger, rule: e.rule }, 'proposed')),
    );
    if (existingProposed.length > 0) {
      const primary = existingProposed[0];
      let supersededDupId: string | undefined;
      for (const extra of existingProposed.slice(1)) {
        supersededDupId = extra.id;
        await storePut(ns(input.scopeType, input.scopeId), extra.id, {
          ...extra,
          status: 'superseded',
          updatedAt: nowIso,
        } as unknown as Record<string, unknown>);
      }
      const updated: ProceduralLearning = {
        ...primary,
        trigger: trigger || primary.trigger || 'general workflow',
        rule,
        confidence: Math.max(
          0,
          Math.min(1, Number.isFinite(Number(input.confidence)) ? Number(input.confidence) : primary.confidence),
        ),
        source: input.source,
        sourceChatId: input.sourceChatId ?? primary.sourceChatId ?? null,
        ...(input.sourceProjectIds?.length
          ? { sourceProjectIds: input.sourceProjectIds.slice(0, 10) }
          : primary.sourceProjectIds?.length
            ? { sourceProjectIds: primary.sourceProjectIds }
            : {}),
        updatedAt: nowIso,
      };
      await storePut(ns(input.scopeType, input.scopeId), updated.id, updated as unknown as Record<string, unknown>);
      await pruneHistoricalLearnings(input.scopeType, input.scopeId, existing);
      invalidateProceduralLearningsCacheForScope(input.scopeType, input.scopeId);
      invalidateTocForScope(input.scopeType, input.scopeId);
      return {
        ok: true,
        learning: updated,
        replacedProposed: true,
        ...(supersededDupId ? { supersededId: supersededDupId } : {}),
      };
    }
  }

  const activeCount = existing.filter(
    (e) => (e.status === 'approved' || e.status === 'proposed') && !(status === 'approved' && e.key === key),
  ).length;
  if (activeCount >= PROCEDURAL_LIMITS.maxPerScope) {
    return { ok: false, reason: 'cap_reached', message: `Scope ${input.scopeType} already has ${PROCEDURAL_LIMITS.maxPerScope} learnings — reject or supersede older entries first.` };
  }

  let supersededId: string | undefined;
  let supersededProposedId: string | undefined;
  if (status === 'approved') {
    for (const prior of existing) {
      if (prior.key === key && (prior.status === 'approved' || prior.status === 'proposed')) {
        if (prior.status === 'approved') supersededId = prior.id;
        else supersededProposedId ??= prior.id;
        await storePut(ns(input.scopeType, input.scopeId), prior.id, {
          ...prior,
          status: 'superseded',
          updatedAt: nowIso,
        } as unknown as Record<string, unknown>);
      }
    }
    supersededId ??= supersededProposedId;
  }

  const learning: ProceduralLearning = {
    id: `lrn_${crypto.randomBytes(6).toString('hex')}`,
    scopeType: input.scopeType,
    scopeId: input.scopeId,
    key,
    trigger: trigger || 'general workflow',
    rule,
    status,
    confidence: Math.max(0, Math.min(1, Number.isFinite(Number(input.confidence)) ? Number(input.confidence) : 0.85)),
    source: input.source,
    sourceChatId: input.sourceChatId ?? null,
    ...(input.sourceProjectIds?.length ? { sourceProjectIds: input.sourceProjectIds.slice(0, 10) } : {}),
    hitCount: 0,
    createdAt: nowIso,
    updatedAt: nowIso,
    reviewedAt: status === 'approved' ? nowIso : null,
  };

  await storePut(ns(input.scopeType, input.scopeId), learning.id, learning as unknown as Record<string, unknown>);
  await pruneHistoricalLearnings(input.scopeType, input.scopeId, existing);
  invalidateProceduralLearningsCacheForScope(input.scopeType, input.scopeId);
  invalidateTocForScope(input.scopeType, input.scopeId);
  return { ok: true, learning, ...(supersededId ? { supersededId } : {}) };
}

export async function setProceduralLearningStatus(
  scopeType: ProceduralScopeType,
  scopeId: string,
  learningId: string,
  nextStatus: 'approved' | 'rejected',
): Promise<{ ok: true; learning: ProceduralLearning; supersededId?: string } | { ok: false; reason: 'not_found' | 'secret'; message: string }> {
  const row = await storeGet<ProceduralLearning>(ns(scopeType, scopeId), learningId);
  if (!row) return { ok: false, reason: 'not_found', message: `No procedural learning "${learningId}" in ${scopeType} scope.` };
  if (nextStatus === 'approved' && learningContainsSecret(`${row.trigger} ${row.rule}`)) {
    return { ok: false, reason: 'secret', message: 'Refused approval: text contains a credential or secret.' };
  }
  const nowIso = new Date().toISOString();
  let supersededId: string | undefined;
  if (nextStatus === 'approved') {
    const existing = await listProceduralLearnings(scopeType, scopeId, { status: 'all', bypassCache: true });
    let supersededProposedId: string | undefined;
    for (const prior of existing) {
      if (prior.id !== row.id && prior.key === row.key && (prior.status === 'approved' || prior.status === 'proposed')) {
        if (prior.status === 'approved') supersededId = prior.id;
        else supersededProposedId ??= prior.id;
        await storePut(ns(scopeType, scopeId), prior.id, { ...prior, status: 'superseded', updatedAt: nowIso } as unknown as Record<string, unknown>);
      }
    }
    supersededId ??= supersededProposedId;
  }
  const updated: ProceduralLearning = {
    ...row,
    status: nextStatus,
    updatedAt: nowIso,
    reviewedAt: nowIso,
  };
  await storePut(ns(scopeType, scopeId), updated.id, updated as unknown as Record<string, unknown>);
  invalidateProceduralLearningsCacheForScope(scopeType, scopeId);
  invalidateTocForScope(scopeType, scopeId);
  return { ok: true, learning: updated, ...(supersededId ? { supersededId } : {}) };
}

/**
 * Update a procedural learning's status (`approved` / `rejected`) and/or edit its
 * trigger/rule text in place. Enforces length bounds, secret scanning, and
 * same-key supersession on approval.
 */
export async function updateProceduralLearning(
  scopeType: ProceduralScopeType,
  scopeId: string,
  learningId: string,
  patch: { status?: 'approved' | 'rejected'; rule?: string; trigger?: string },
): Promise<
  | { ok: true; learning: ProceduralLearning; supersededId?: string }
  | { ok: false; reason: 'not_found' | 'invalid' | 'secret'; message: string }
> {
  const row = await storeGet<ProceduralLearning>(ns(scopeType, scopeId), learningId);
  if (!row) {
    return { ok: false, reason: 'not_found', message: `No procedural learning "${learningId}" in ${scopeType} scope.` };
  }

  const nextRule = patch.rule !== undefined
    ? sanitizeLearningText(patch.rule, PROCEDURAL_LIMITS.ruleMaxChars)
    : row.rule;
  const nextTrigger = patch.trigger !== undefined
    ? sanitizeLearningText(patch.trigger, PROCEDURAL_LIMITS.triggerMaxChars) || 'general workflow'
    : row.trigger;

  if (nextRule.length < 8) {
    return { ok: false, reason: 'invalid', message: 'Procedural learning rule must be at least 8 characters.' };
  }
  if (learningContainsSecret(`${nextTrigger} ${nextRule}`)) {
    return { ok: false, reason: 'secret', message: 'Refused: text appears to contain a credential or secret.' };
  }

  const nextStatus: ProceduralLearningStatus = patch.status ?? row.status;
  const nowIso = new Date().toISOString();
  let supersededId: string | undefined;

  if (nextStatus === 'approved' && row.status !== 'approved') {
    const existing = await listProceduralLearnings(scopeType, scopeId, { status: 'all', bypassCache: true });
    let supersededProposedId: string | undefined;
    for (const prior of existing) {
      if (prior.id !== row.id && prior.key === row.key && (prior.status === 'approved' || prior.status === 'proposed')) {
        if (prior.status === 'approved') supersededId = prior.id;
        else supersededProposedId ??= prior.id;
        await storePut(ns(scopeType, scopeId), prior.id, {
          ...prior,
          status: 'superseded',
          updatedAt: nowIso,
        } as unknown as Record<string, unknown>);
      }
    }
    supersededId ??= supersededProposedId;
  }

  const updated: ProceduralLearning = {
    ...row,
    trigger: nextTrigger,
    rule: nextRule,
    status: nextStatus,
    updatedAt: nowIso,
    reviewedAt: patch.status ? nowIso : row.reviewedAt,
  };
  await storePut(ns(scopeType, scopeId), updated.id, updated as unknown as Record<string, unknown>);
  invalidateProceduralLearningsCacheForScope(scopeType, scopeId);
  invalidateTocForScope(scopeType, scopeId);
  return { ok: true, learning: updated, ...(supersededId ? { supersededId } : {}) };
}

/**
 * Render active APPROVED procedural learnings across Global → User → Folder Chain
 * for injection into the Tier-0 KV-cache-stable prompt prefix.
 * Proposed / rejected / superseded entries NEVER enter the prompt.
 * Never throws (fail-open to '').
 */
export async function loadActiveProceduralBlock(opts: {
  userId?: string | null;
  projectChainIds?: string[];
  includeGlobal?: boolean;
}): Promise<string> {
  try {
    const reads: Array<Promise<{ label: string; items: ProceduralLearning[] }>> = [];
    if (opts.includeGlobal !== false) {
      reads.push(
        listProceduralLearnings('global', 'instance', { status: 'approved' })
          .then((items) => ({ label: 'Global', items }))
          .catch(() => ({ label: 'Global', items: [] })),
      );
    }
    if (opts.userId) {
      reads.push(
        listProceduralLearnings('user', opts.userId, { status: 'approved' })
          .then((items) => ({ label: 'User', items }))
          .catch(() => ({ label: 'User', items: [] })),
      );
    }
    const chain = [...new Set((opts.projectChainIds || []).filter(Boolean))];
    for (const pid of chain) {
      reads.push(
        listProceduralLearnings('project', pid, { status: 'approved' })
          .then((items) => ({ label: 'Project', items }))
          .catch(() => ({ label: 'Project', items: [] })),
      );
    }
    const groups = await Promise.all(reads);

    // Dedupe by normalized key (nearest/most-specific scope wins: Project > User > Global)
    const byKey = new Map<string, { label: string; item: ProceduralLearning }>();
    for (const g of groups) {
      for (const item of g.items.slice(0, PROCEDURAL_LIMITS.maxApprovedInPromptPerScope)) {
        byKey.set(item.key, { label: g.label, item });
      }
    }
    if (byKey.size === 0) return '';

    const lines: string[] = [
      '[PROCEDURAL LEARNINGS — approved workflow conventions for this user/project; follow unless the user overrides in this message]',
    ];
    let chars = lines[0].length;
    for (const { label, item } of byKey.values()) {
      const line = `- [${label} · ${item.trigger}] ${item.rule}`;
      if (chars + line.length + 1 > PROCEDURAL_LIMITS.maxPromptChars) break;
      lines.push(line);
      chars += line.length + 1;
    }
    return lines.length > 1 ? lines.join('\n') : '';
  } catch {
    return '';
  }
}

// ── Automatic Correction → Procedural Learning Detector ───────────────────────

const CORRECTION_PROCEDURAL_RE = /\b(from now on|going forward|in the future|always (use|format|include|write|output|prefer|keep|show|default|run|check|verify)|never (use|ask|format|include|assume|mention|default|do|send|put)|please always|please never|stop (using|doing|asking|putting|formatting))\b/i;

export interface CorrectionCandidate {
  trigger: string;
  rule: string;
  key: string;
}

/**
 * Pure deterministic detector for explicit user workflow corrections
 * ("from now on always use CAD", "never ask for a GitHub repo on a blank folder").
 * Returns a clean procedural candidate to record as `proposed`, or null if the
 * message is not a standing workflow directive.
 */
export function detectCorrectionProceduralCandidate(userMessage: string): CorrectionCandidate | null {
  const raw = String(userMessage || '').trim();
  if (raw.length < 18 || raw.length > 600) return null;
  if (!CORRECTION_PROCEDURAL_RE.test(raw)) return null;
  if (learningContainsSecret(raw)) return null;
  // Extract the sentence containing the directive
  const sentences = raw.split(/(?<=[.!?])\s+|\n+/).map((s) => s.trim()).filter(Boolean);
  const hit = sentences.find((s) => CORRECTION_PROCEDURAL_RE.test(s)) || raw;
  const cleanRule = sanitizeLearningText(hit, PROCEDURAL_LIMITS.ruleMaxChars);
  if (cleanRule.length < 14) return null;
  const keyTokens = cleanRule
    .toLowerCase()
    .replace(/\b(from|now|on|going|forward|in|the|future|please|always|never|stop|that|this|with|for|when|you|your|my|our)\b/g, ' ')
    .match(/[a-z0-9]{3,}/g) || [];
  const key = normalizeLearningKey(keyTokens.slice(0, 5).join('_')) || 'workflow_preference';
  return {
    trigger: 'user workflow preference',
    rule: cleanRule,
    key,
  };
}

/**
 * Language-agnostic procedural candidate builder used when the multilingual
 * neural write gate classifies a user turn as a standing reusable workflow rule
 * (in any language). Secret-scanned & bounded; proposed entries never enter
 * prompts until approved.
 */
export function buildProceduralCandidateFromMessage(userMessage: string): CorrectionCandidate | null {
  const raw = String(userMessage || '').trim();
  if (raw.length < 10 || raw.length > 600) return null;
  if (learningContainsSecret(raw)) return null;
  const cleanRule = sanitizeLearningText(raw, PROCEDURAL_LIMITS.ruleMaxChars);
  if (cleanRule.length < 10) return null;
  const asciiTokens = cleanRule
    .toLowerCase()
    .replace(/\b(from|now|on|going|forward|in|the|future|please|always|never|stop|that|this|with|for|when|you|your|my|our)\b/g, ' ')
    .match(/[a-z0-9]{3,}/g) || [];
  const key = asciiTokens.length > 0
    ? normalizeLearningKey(asciiTokens.slice(0, 5).join('_'))
    : `rule_${crypto.createHash('sha1').update(cleanRule.toLowerCase()).digest('hex').slice(0, 10)}`;
  return {
    trigger: 'user workflow preference',
    rule: cleanRule,
    key: key || 'workflow_preference',
  };
}

/**
 * Forget-cascade helper: delete any user-scope procedural learnings whose
 * key, trigger, or rule matches a forgotten fact predicate. Never throws.
 */
export async function purgeRejectedProceduralLearnings(
  userId: string,
  predicate: (text: string) => boolean,
): Promise<number> {
  if (!userId || typeof predicate !== 'function') return 0;
  try {
    const items = await listProceduralLearnings('user', userId, { bypassCache: true });
    let deleted = 0;
    for (const item of items) {
      if (predicate(`${item.key} ${item.trigger} ${item.rule}`)) {
        await storeDelete(ns('user', userId), item.id).catch(() => undefined);
        deleted++;
      }
    }
    if (deleted > 0) {
      invalidateProceduralLearningsCacheForScope('user', userId);
      invalidateTocForScope('user', userId);
    }
    return deleted;
  } catch {
    return 0;
  }
}

// ── Sleep-Time Cross-Project Promotion ────────────────────────────────────────

function tokenSet(text: string): Set<string> {
  return new Set((text.toLowerCase().match(/[a-z0-9_./-]{4,}/g) || []));
}

function jaccardSimilarity(a: Set<string>, b: Set<string>): number {
  if (!a.size || !b.size) return 0;
  let inter = 0;
  for (const t of a) if (b.has(t)) inter++;
  return inter / (a.size + b.size - inter);
}

/**
 * Sleep-time cross-project promotion (called from memory-maintenance dream cycle):
 * Scans a user's owned projects' approved procedural learnings; when >= 2 distinct
 * projects carry the same key or Jaccard-similar (>= 0.55) rule, auto-approves a
 * deduplicated user-scope learning citing `sourceProjectIds` (reversible anytime
 * in Memory → Learnings, and never resurrecting rejected rules).
 * Returns the number of newly promoted rules. Never throws.
 */
export async function promoteCrossProjectLearnings(userId: string): Promise<number> {
  if (!userId) return 0;
  try {
    // Wave-11 P1: exclude archived folders, archived subtrees, and
    // crossProjectMemory: false folders from nightly cross-project promotion.
    const rawProjects = await prisma.crossModelProject.findMany({
      where: { userId, ...excludeUserSpaceWhere(), archivedAt: null },
      select: { id: true, name: true },
      take: 60,
    });
    const enabledSet = new Set(await filterCrossProjectEnabledIds(rawProjects.map((p) => p.id)));
    const projects = rawProjects.filter((p) => enabledSet.has(p.id));
    if (projects.length < 2) return 0;

    const perProject: Array<{ projectId: string; item: ProceduralLearning; tokens: Set<string> }> = [];
    for (const p of projects) {
      const approved = await listProceduralLearnings('project', p.id, { status: 'approved' }).catch(() => []);
      for (const item of approved) {
        perProject.push({ projectId: p.id, item, tokens: tokenSet(`${item.trigger} ${item.rule}`) });
      }
    }
    if (perProject.length < 2) return 0;

    const existingUser = await listProceduralLearnings('user', userId, { bypassCache: true });
    // Include 'rejected' so user-rejected promotions are never resurrected nightly.
    const existingKeys = new Set(
      existingUser.filter((e) => e.status === 'approved' || e.status === 'proposed' || e.status === 'rejected').map((e) => e.key),
    );

    // Group matching rules across distinct projects
    const visited = new Set<number>();
    let promoted = 0;
    for (let i = 0; i < perProject.length; i++) {
      if (visited.has(i)) continue;
      const anchor = perProject[i];
      const clusterProjects = new Set<string>([anchor.projectId]);
      const members = [anchor];
      for (let j = i + 1; j < perProject.length; j++) {
        if (visited.has(j)) continue;
        const cand = perProject[j];
        if (cand.projectId === anchor.projectId) continue;
        const sameKey = cand.item.key === anchor.item.key;
        const sim = sameKey ? 1 : jaccardSimilarity(anchor.tokens, cand.tokens);
        if (sim >= PROCEDURAL_LIMITS.promotionJaccardThreshold) {
          visited.add(j);
          clusterProjects.add(cand.projectId);
          members.push(cand);
        }
      }
      if (clusterProjects.size < 2) continue;
      visited.add(i);
      // Prefer the newest wording
      members.sort((a, b) => String(b.item.updatedAt).localeCompare(String(a.item.updatedAt)));
      const best = members[0].item;
      if (existingKeys.has(best.key)) continue;

      const res = await upsertProceduralLearning({
        scopeType: 'user',
        scopeId: userId,
        key: best.key,
        trigger: best.trigger,
        rule: best.rule,
        source: 'cross_project_promotion',
        sourceChatId: best.sourceChatId,
        sourceProjectIds: [...clusterProjects],
        confidence: Math.min(0.95, 0.7 + clusterProjects.size * 0.1),
        autoApprove: true, // living learning: auto-promote recurring approved cross-project rules (reversible in Memory → Learnings)
      });
      if (res.ok && !res.deduplicated) {
        existingKeys.add(best.key);
        promoted++;
      }
    }
    if (promoted > 0) {
      logger.info(`procedural-learnings: sleep-time dream auto-promoted ${promoted} cross-project rule(s) for user ${userId.slice(0, 8)}`);
    }
    return promoted;
  } catch (err: any) {
    logger.warn(`procedural-learnings: cross-project promotion failed (non-fatal): ${err?.message ?? err}`);
    return 0;
  }
}

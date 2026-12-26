/**
 * Postgres-Native Temporal Entity Knowledge Graph (Memory & Context Upgrade — Phase 3).
 *
 * Inspired by Zep / Graphiti bi-temporal knowledge graphs, built natively on
 * Digby's existing Postgres instance (zero Neo4j / external graph DB ops cost):
 *   - `digby_memory_entities`: canonical entities scoped to `(user_id, scope_type, scope_id)`
 *     so homonyms across projects ("Mercury" bank vs "Mercury" project) stay cleanly disambiguated.
 *   - `digby_memory_edges`: typed `(subject_id, predicate, object_id | object_literal)` facts
 *     with bi-temporal validity (`valid_from`, `valid_to`). When a functional fact changes
 *     (e.g. pricing, status, CEO, deadline, primary_model), the prior active edge is closed
 *     with `valid_to = NOW()` rather than overwritten — preserving full audit history while
 *     keeping active recall (`valid_to IS NULL`) contradiction-free.
 *
 * Storage is created idempotently at runtime (same race-safe pattern as unified-memory.service.ts).
 * All writes are secret-scanned (`redactInboundSecrets`) and best-effort fail-open.
 */

import * as crypto from 'crypto';
import prisma from '../../../config/database';
import logger from '../../../utils/logger';
import { redactInboundSecrets } from '../platform/secret-scan';
import { ownedProjectIds } from './memory-access';
import { guardCreateIndexSql, guardCreateTableSql, PG_INDEX_EXISTS_SQL } from './ddl-guard';
import { sanitizeUserFactLine } from './user-facts-sanitize';
import {
  broadcastMemoryCacheInvalidation,
  registerMemoryCacheInvalidationListener,
} from './memory-cache-sync';

export type GraphScopeType = 'project' | 'user';

export interface GraphEntityRecord {
  id: string;
  userId: string;
  scopeType: GraphScopeType;
  scopeId: string;
  canonicalName: string;
  normalizedName: string;
  entityType: string;
  aliases: string[];
  summary: string | null;
  updatedAt: Date;
}

export interface GraphEdgeRecord {
  id: string;
  userId: string;
  scopeType: GraphScopeType;
  scopeId: string;
  subjectId: string;
  subjectName: string;
  subjectType: string;
  predicate: string;
  objectId: string | null;
  objectName: string | null;
  objectLiteral: string | null;
  factText: string;
  confidence: number;
  validFrom: Date;
  validTo: Date | null;
  sourceChatId: string | null;
}

export interface GraphTripleInput {
  subject: string;
  subjectType?: string;
  predicate: string;
  object: string;
  objectType?: string | null;
  factText?: string;
  confidence?: number;
  supersedes?: boolean;
  aliases?: string[];
}

/**
 * Predicates that are single-valued by nature: recording a new value for the
 * same `(subject, predicate)` automatically supersedes the prior active edge
 * by setting `valid_to = NOW()`.
 */
export const FUNCTIONAL_PREDICATES = new Set([
  'status', 'stage', 'role', 'title', 'ceo', 'cto', 'founder', 'owner', 'lead',
  'price', 'pricing', 'cost', 'budget', 'rate', 'valuation', 'revenue',
  'location', 'hq', 'headquarters', 'city', 'country', 'timezone',
  'email', 'phone', 'url', 'website', 'base_url', 'endpoint',
  'primary_model', 'default_model', 'deadline', 'target_date', 'launch_date',
  'decision', 'verdict', 'jurisdiction', 'currency',
]);

const ENTITY_TYPES = new Set([
  'person', 'organization', 'company', 'project', 'product', 'system',
  'model', 'concept', 'location', 'document', 'deal', 'event', 'metric',
]);

export function normalizeEntityName(name: string): string {
  return String(name || '')
    .toLowerCase()
    .replace(/[^a-z0-9\s.-]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 120);
}

export function normalizePredicate(predicate: string): string {
  return String(predicate || '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '_')
    .replace(/^_+|_+$/g, '')
    .slice(0, 64) || 'related_to';
}

export function normalizeEntityType(entityType?: string | null): string {
  const clean = String(entityType || '').toLowerCase().trim();
  return ENTITY_TYPES.has(clean) ? clean : 'concept';
}

export function isFunctionalPredicate(predicate: string): boolean {
  const norm = normalizePredicate(predicate);
  return FUNCTIONAL_PREDICATES.has(norm);
}

export function graphTextContainsSecret(text: string): boolean {
  if (!text) return false;
  return redactInboundSecrets(text) !== text;
}

const GENERIC_GRAPH_ENTITY_NAMES = new Set([
  'user', 'the user', 'assistant', 'digby', 'ai', 'self', 'me', 'myself',
  'person', 'someone', 'somebody', 'everyone', 'they', 'customer', 'client',
  'unknown', 'none', 'n/a', 'general', 'today', 'yesterday', 'tomorrow',
  'conversation', 'chat', 'question', 'answer', 'email', 'message', 'draft',
  'summary', 'note', 'notes', 'topic', 'item', 'items', 'list', 'result',
]);

const LOW_VALUE_ENTITY_TITLE_RE = /\b(comparison|versus|\bvs\.?\b|buying guide|shopping guide|best things|top \d+|how to|list of|review of|recommendations? for|pros and cons)\b/i;

/**
 * Reject generic placeholders ("User", "Assistant") and sentence-like /
 * product-comparison pseudo-entities ("mini and compact flat iron comparison")
 * so the Knowledge Graph stores only durable canonical entities. Pure.
 */
export function isLowValueGraphEntityName(name: string): boolean {
  const clean = String(name || '').trim();
  const norm = normalizeEntityName(clean);
  if (!clean || norm.length < 2) return true;
  if (GENERIC_GRAPH_ENTITY_NAMES.has(norm)) return true;
  if (clean.length > 65) return true;
  if (norm.split(' ').length >= 8) return true;
  if (LOW_VALUE_ENTITY_TITLE_RE.test(clean)) return true;
  return false;
}

// ── Idempotent Table DDL ─────────────────────────────────────────────────────

let graphTablesReady: Promise<void> | null = null;

export function __resetGraphTablesForTests(): void {
  graphTablesReady = null;
  topEntityCache.clear();
}

export const GRAPH_ENTITIES_DDL = `
  CREATE TABLE IF NOT EXISTS digby_memory_entities (
    id text PRIMARY KEY,
    user_id text NOT NULL,
    scope_type text NOT NULL,
    scope_id text NOT NULL,
    canonical_name text NOT NULL,
    normalized_name text NOT NULL,
    entity_type text NOT NULL DEFAULT 'concept',
    aliases text[] NOT NULL DEFAULT '{}',
    summary text,
    updated_at timestamptz NOT NULL DEFAULT now(),
    created_at timestamptz NOT NULL DEFAULT now()
  )`;

export const GRAPH_EDGES_DDL = `
  CREATE TABLE IF NOT EXISTS digby_memory_edges (
    id text PRIMARY KEY,
    user_id text NOT NULL,
    scope_type text NOT NULL,
    scope_id text NOT NULL,
    subject_id text NOT NULL,
    predicate text NOT NULL,
    object_id text,
    object_literal text,
    fact_text text NOT NULL,
    confidence real NOT NULL DEFAULT 0.85,
    valid_from timestamptz NOT NULL DEFAULT now(),
    valid_to timestamptz,
    source_chat_id text,
    created_at timestamptz NOT NULL DEFAULT now()
  )`;

async function ensureGraphTables(): Promise<void> {
  if (!graphTablesReady) {
    graphTablesReady = (async () => {
      try {
        await prisma.$executeRawUnsafe(guardCreateTableSql('digby_memory_entities', GRAPH_ENTITIES_DDL));
        await prisma.$executeRawUnsafe(guardCreateTableSql('digby_memory_edges', GRAPH_EDGES_DDL));
        await prisma.$executeRawUnsafe(guardCreateIndexSql(
          'digby_memory_entities', 'digby_kg_ent_scope_norm_uidx',
          `CREATE UNIQUE INDEX IF NOT EXISTS digby_kg_ent_scope_norm_uidx ON digby_memory_entities (user_id, scope_type, scope_id, normalized_name)`,
        ));
        await prisma.$executeRawUnsafe(guardCreateIndexSql(
          'digby_memory_entities', 'digby_kg_ent_user_norm_idx',
          `CREATE INDEX IF NOT EXISTS digby_kg_ent_user_norm_idx ON digby_memory_entities (user_id, normalized_name)`,
        ));
        await prisma.$executeRawUnsafe(guardCreateIndexSql(
          'digby_memory_edges', 'digby_kg_edge_scope_active_idx',
          `CREATE INDEX IF NOT EXISTS digby_kg_edge_scope_active_idx ON digby_memory_edges (user_id, scope_type, scope_id, valid_to)`,
        ));
        await prisma.$executeRawUnsafe(guardCreateIndexSql(
          'digby_memory_edges', 'digby_kg_edge_subj_pred_idx',
          `CREATE INDEX IF NOT EXISTS digby_kg_edge_subj_pred_idx ON digby_memory_edges (subject_id, predicate, valid_to)`,
        ));
        await prisma.$executeRawUnsafe(guardCreateIndexSql(
          'digby_memory_edges', 'digby_kg_edge_obj_idx',
          `CREATE INDEX IF NOT EXISTS digby_kg_edge_obj_idx ON digby_memory_edges (object_id, valid_to)`,
        ));
        if (process.env.NODE_ENV !== 'test') {
          void ensureGraphConcurrentIndexes().catch(() => undefined);
        }
      } catch (err: any) {
        // Concurrent boot race on CREATE TABLE IF NOT EXISTS can hit pg_type_typname_nsp_index.
        // Verify both tables actually exist before giving up.
        const probe = await prisma.$queryRawUnsafe<Array<{ e: string | null; r: string | null }>>(
          `SELECT to_regclass('digby_memory_entities')::text AS e, to_regclass('digby_memory_edges')::text AS r`
        ).catch(() => []);
        if (!probe[0]?.e || !probe[0]?.r) {
          throw err;
        }
      }
    })().catch((err) => {
      graphTablesReady = null;
      throw err;
    });
  }
  return graphTablesReady;
}

/**
 * Zero-lock concurrent GIN indexes for fast KG entity linking:
 *   1. `digby_kg_ent_aliases_gin_idx` accelerates `aliases && $2::text[]`
 *   2. `digby_kg_ent_norm_trgm_idx` (`pg_trgm`) accelerates POSIX regex
 *      entity matching (`normalized_name ~* rx`) without full-user scans.
 * Probes pg_indexes read-only first so already-indexed instances take 0 locks.
 * Never throws (fail-open on minimal Postgres instances without pg_trgm).
 */
export async function ensureGraphConcurrentIndexes(): Promise<{ aliasesCreated: boolean; trgmCreated: boolean }> {
  let aliasesCreated = false;
  let trgmCreated = false;
  try {
    const hasAliasesGin = await prisma.$queryRawUnsafe<Array<{ ok: number }>>(
      PG_INDEX_EXISTS_SQL, 'digby_memory_entities', 'digby_kg_ent_aliases_gin_idx',
    ).catch(() => []);
    if (!(Array.isArray(hasAliasesGin) && hasAliasesGin.length > 0)) {
      await prisma.$executeRawUnsafe(
        `CREATE INDEX CONCURRENTLY IF NOT EXISTS digby_kg_ent_aliases_gin_idx ON digby_memory_entities USING gin (aliases)`,
      );
      aliasesCreated = true;
    }
  } catch (err: any) {
    logger.debug(`knowledge-graph: aliases GIN build skipped (non-fatal): ${err?.message ?? err}`);
  }
  try {
    const hasTrgmIdx = await prisma.$queryRawUnsafe<Array<{ ok: number }>>(
      PG_INDEX_EXISTS_SQL, 'digby_memory_entities', 'digby_kg_ent_norm_trgm_idx',
    ).catch(() => []);
    if (!(Array.isArray(hasTrgmIdx) && hasTrgmIdx.length > 0)) {
      await prisma.$executeRawUnsafe(`CREATE EXTENSION IF NOT EXISTS pg_trgm`).catch(() => undefined);
      await prisma.$executeRawUnsafe(
        `CREATE INDEX CONCURRENTLY IF NOT EXISTS digby_kg_ent_norm_trgm_idx ON digby_memory_entities USING gin (normalized_name gin_trgm_ops)`,
      );
      trgmCreated = true;
    }
  } catch (err: any) {
    logger.debug(`knowledge-graph: pg_trgm GIN build skipped (non-fatal): ${err?.message ?? err}`);
  }
  return { aliasesCreated, trgmCreated };
}

// ── Top-Entity Cache (60s TTL for Memory TOC) ────────────────────────────────

const TOP_ENTITY_CACHE_TTL_MS = 60_000;
const TOP_ENTITY_CACHE_MAX = 500;
const topEntityCache = new Map<string, { at: number; entities: Array<{ name: string; type: string }> }>();

function setTopEntityCache(cacheKey: string, entities: Array<{ name: string; type: string }>, now = Date.now()): void {
  topEntityCache.delete(cacheKey);
  if (topEntityCache.size >= TOP_ENTITY_CACHE_MAX) {
    for (const [k, v] of topEntityCache) {
      if (now - v.at >= TOP_ENTITY_CACHE_TTL_MS) topEntityCache.delete(k);
    }
    while (topEntityCache.size >= TOP_ENTITY_CACHE_MAX) {
      const oldest = topEntityCache.keys().next().value;
      if (oldest === undefined) break;
      topEntityCache.delete(oldest);
    }
  }
  topEntityCache.set(cacheKey, { at: now, entities });
}

function invalidateLocalTopEntityCache(userId: string): void {
  for (const key of topEntityCache.keys()) {
    if (key.startsWith(`${userId}:`)) topEntityCache.delete(key);
  }
}

registerMemoryCacheInvalidationListener('kg_top', invalidateLocalTopEntityCache);

function invalidateTopEntityCache(userId: string): void {
  if (!userId) return;
  invalidateLocalTopEntityCache(userId);
  broadcastMemoryCacheInvalidation('kg_top', userId);
}

// ── Upsert Entities & Bi-Temporal Edges ──────────────────────────────────────

async function upsertEntityRow(params: {
  userId: string;
  scopeType: GraphScopeType;
  scopeId: string;
  canonicalName: string;
  entityType?: string | null;
  aliases?: string[];
}): Promise<string | null> {
  const canonical = sanitizeUserFactLine(params.canonicalName).slice(0, 140);
  const normalized = normalizeEntityName(canonical);
  if (!canonical || normalized.length < 2) return null;
  if (isLowValueGraphEntityName(canonical)) return null;
  if (graphTextContainsSecret(canonical)) return null;

  const entityType = normalizeEntityType(params.entityType);
  const cleanAliases = (params.aliases || [])
    .map((a) => normalizeEntityName(sanitizeUserFactLine(a).slice(0, 140)))
    .filter((a) => a.length >= 2 && a !== normalized)
    .slice(0, 8);
  const id = `ent_${crypto.randomBytes(8).toString('hex')}`;

  const rows = await prisma.$queryRawUnsafe<Array<{ id: string }>>(
    `INSERT INTO digby_memory_entities
       (id, user_id, scope_type, scope_id, canonical_name, normalized_name, entity_type, aliases, updated_at)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8::text[], now())
     ON CONFLICT (user_id, scope_type, scope_id, normalized_name)
     DO UPDATE SET
       canonical_name = CASE WHEN length(EXCLUDED.canonical_name) >= length(digby_memory_entities.canonical_name)
                             THEN EXCLUDED.canonical_name ELSE digby_memory_entities.canonical_name END,
       entity_type = CASE WHEN digby_memory_entities.entity_type = 'concept' AND EXCLUDED.entity_type <> 'concept'
                          THEN EXCLUDED.entity_type ELSE digby_memory_entities.entity_type END,
       aliases = ARRAY(SELECT DISTINCT x FROM unnest(digby_memory_entities.aliases || EXCLUDED.aliases) AS x WHERE x <> ''),
       updated_at = now()
     RETURNING id`,
    id,
    params.userId,
    params.scopeType,
    params.scopeId,
    canonical,
    normalized,
    entityType,
    cleanAliases,
  );
  return rows[0]?.id ?? null;
}

export async function upsertGraphTriples(params: {
  userId: string;
  scopeType: GraphScopeType;
  scopeId: string;
  triples: GraphTripleInput[];
  sourceChatId?: string | null;
}): Promise<{ stored: number; superseded: number; rejectedSecrets: number }> {
  const { userId, scopeType, scopeId, triples, sourceChatId } = params;
  if (!userId || !scopeId || !Array.isArray(triples) || !triples.length) {
    return { stored: 0, superseded: 0, rejectedSecrets: 0 };
  }

  await ensureGraphTables();
  let stored = 0;
  let superseded = 0;
  let rejectedSecrets = 0;

  for (const raw of triples.slice(0, 12)) {
    const subject = sanitizeUserFactLine(raw?.subject).slice(0, 140);
    const object = sanitizeUserFactLine(raw?.object).slice(0, 140);
    const predicate = normalizePredicate(sanitizeUserFactLine(raw?.predicate).slice(0, 80));
    if (subject.length < 2 || object.length < 1 || !predicate) continue;

    const factText = sanitizeUserFactLine(
      raw?.factText || `${subject} ${predicate.replace(/_/g, ' ')} ${object}`,
    ).slice(0, 320);

    if (
      graphTextContainsSecret(subject) ||
      graphTextContainsSecret(object) ||
      graphTextContainsSecret(factText)
    ) {
      rejectedSecrets += 1;
      continue;
    }

    const subjectId = await upsertEntityRow({
      userId,
      scopeType,
      scopeId,
      canonicalName: subject,
      entityType: raw.subjectType,
      aliases: raw.aliases,
    });
    if (!subjectId) continue;

    // If objectType is provided (and looks like a named entity rather than a pure value),
    // also link it as a first-class entity node so 2-hop graph traversal works!
    let objectId: string | null = null;
    const objNorm = normalizeEntityName(object);
    if (raw.objectType && ENTITY_TYPES.has(String(raw.objectType).toLowerCase()) && objNorm.length >= 2 && object.length <= 100) {
      objectId = await upsertEntityRow({
        userId,
        scopeType,
        scopeId,
        canonicalName: object,
        entityType: raw.objectType,
      });
    }
    const objectLiteral = object.slice(0, 240);
    const confidence = Number.isFinite(raw.confidence) ? Math.max(0.1, Math.min(1, Number(raw.confidence))) : 0.85;

    // Check active edges for (subject_id, predicate)
    const active = await prisma.$queryRawUnsafe<Array<{ id: string; object_id: string | null; object_literal: string | null }>>(
      `SELECT id, object_id, object_literal
       FROM digby_memory_edges
       WHERE subject_id = $1 AND predicate = $2 AND valid_to IS NULL`,
      subjectId,
      predicate,
    );

    // Wave-9 F6: non-ASCII literals (e.g. "東京" vs "大阪") normalize to "" —
    // never match two distinct non-ASCII literals because "" === "".
    const objFallbackKey = objectLiteral.trim().toLowerCase();
    const exactMatch = active.find((e) => {
      if (objectId && e.object_id === objectId) return true;
      if (!e.object_literal) return false;
      const existingNorm = normalizeEntityName(e.object_literal);
      if (objNorm.length > 0 && existingNorm.length > 0) {
        return existingNorm === objNorm;
      }
      return e.object_literal.trim().toLowerCase() === objFallbackKey;
    });
    if (exactMatch) {
      // Idempotent refresh — no duplicate active edge
      await prisma.$executeRawUnsafe(
        `UPDATE digby_memory_edges
         SET fact_text = $2, confidence = GREATEST(confidence, $3), source_chat_id = COALESCE($4, source_chat_id)
         WHERE id = $1`,
        exactMatch.id,
        factText,
        confidence,
        sourceChatId ?? null,
      );
      stored += 1;
      continue;
    }

    // Bi-temporal supersession: close conflicting active edges on functional predicates or explicit supersedes
    if (active.length > 0 && (raw.supersedes === true || isFunctionalPredicate(predicate))) {
      const idsToClose = active.map((e) => e.id);
      await prisma.$executeRawUnsafe(
        `UPDATE digby_memory_edges SET valid_to = now() WHERE id = ANY($1::text[]) AND valid_to IS NULL`,
        idsToClose,
      );
      superseded += idsToClose.length;
    }

    const edgeId = `edg_${crypto.randomBytes(8).toString('hex')}`;
    await prisma.$executeRawUnsafe(
      `INSERT INTO digby_memory_edges
         (id, user_id, scope_type, scope_id, subject_id, predicate, object_id, object_literal, fact_text, confidence, valid_from, valid_to, source_chat_id)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, now(), NULL, $11)`,
      edgeId,
      userId,
      scopeType,
      scopeId,
      subjectId,
      predicate,
      objectId,
      objectLiteral,
      factText,
      confidence,
      sourceChatId ?? null,
    );
    stored += 1;
  }

  if (stored > 0) invalidateTopEntityCache(userId);
  return { stored, superseded, rejectedSecrets };
}

// ── Query Token Extraction ───────────────────────────────────────────────────

const QUERY_STOPWORDS = new Set([
  // Self-contained full English stopword set (including ALL 3-letter stopwords
  // so casual prose never fires entity lookups; avoids importing memory-relevance
  // which many unrelated Jest suites partially mock).
  'the', 'and', 'for', 'are', 'but', 'not', 'you', 'your', 'yours', 'all', 'any',
  'can', 'could', 'would', 'should', 'may', 'might', 'shall', 'will', 'must',
  'has', 'have', 'had', 'was', 'were', 'been', 'being', 'this', 'that', 'these',
  'those', 'with', 'without', 'from', 'into', 'onto', 'about', 'above', 'below',
  'over', 'under', 'again', 'then', 'than', 'when', 'where', 'while', 'which',
  'who', 'whom', 'whose', 'what', 'why', 'how', 'here', 'there', 'their',
  'them', 'they', 'she', 'her', 'him', 'his', 'its', 'our', 'ours', 'out',
  'off', 'per', 'via', 'get', 'gets', 'got', 'let', 'lets', 'like', 'just',
  'also', 'very', 'much', 'more', 'most', 'some', 'such', 'only', 'other',
  'own', 'same', 'too', 'does', 'did', 'doing', 'don', 'dont', 'doesnt',
  'please', 'thanks', 'thank', 'hello', 'okay', 'yes', 'yeah', 'nope',
  'want', 'wants', 'need', 'needs', 'make', 'makes', 'give', 'gives',
  'tell', 'show', 'know', 'think', 'user', 'users', 'thing', 'things',
  'something', 'anything', 'everything', 'nothing', 'someone', 'anyone',
  'one', 'two', 'new', 'now', 'today', 'currently', 'current', 'really',
  'good', 'best', 'better', 'great', 'nice', 'help', 'use', 'uses', 'using',
  'way', 'ways', 'lot', 'bit', 'etc', 'because', 'since', 'before',
  'project', 'status', 'update', 'summary', 'digby', 'mine', 'made', 'done',
  'said', 'told', 'asked', 'seen', 'came', 'come', 'went', 'take', 'took',
  'look', 'find', 'keep', 'call', 'back', 'even', 'still', 'well', 'ever',
  'many', 'every', 'each', 'both', 'few', 'after', 'further', 'once', 'nor',
  'buy', 'pay', 'add', 'old', 'big', 'top', 'end', 'day', 'age', 'bad', 'run',
  'try', 'ask', 'set', 'put', 'see', 'saw', 'say', 'hey', 'bye',
]);

/** Escape regex metacharacters for safe Postgres POSIX word-boundary matching (`\m...\M`). */
export function escapePostgresRegex(literal: string): string {
  return literal.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/**
 * Extract candidate entity search terms (both multi-word proper-noun phrases and
 * distinctive single tokens) from a natural-language query. Pure & deterministic.
 */
export function extractQueryEntityCandidates(query: string): string[] {
  const raw = String(query || '').trim();
  if (!raw) return [];
  const out: string[] = [];
  const seen = new Set<string>();
  const add = (s: string) => {
    const norm = normalizeEntityName(s);
    if (norm.length < 3 || QUERY_STOPWORDS.has(norm) || seen.has(norm)) return;
    seen.add(norm);
    out.push(norm);
  };

  // 1. Capitalized multi-word phrases (e.g. "Canada Quant", "DeepSeek V4", "Nova Scotia")
  const properRe = /\b([A-Z][A-Za-z0-9.-]+(?:\s+[A-Z0-9][A-Za-z0-9.-]+){1,3})\b/g;
  let m: RegExpExecArray | null;
  while ((m = properRe.exec(raw)) !== null) {
    add(m[1]);
  }
  // 2. Quoted phrases
  const quoteRe = /["']([^"']{3,60})["']/g;
  while ((m = quoteRe.exec(raw)) !== null) {
    add(m[1]);
  }
  // 3. Distinctive single tokens (>= 3 chars, not stopword)
  for (const tok of raw.split(/[^A-Za-z0-9.-]+/)) {
    if (tok.length >= 3) add(tok);
    if (out.length >= 12) break;
  }
  return out.slice(0, 12);
}

// ── Project-Scoped 1-Hop / 2-Hop Recall ──────────────────────────────────────

export interface GraphQueryResult {
  entities: Array<{
    id: string;
    name: string;
    type: string;
    scopeType: GraphScopeType;
    scopeId: string;
    aliases: string[];
  }>;
  edges: Array<{
    id: string;
    subject: string;
    predicate: string;
    object: string;
    factText: string;
    confidence: number;
    validFrom: string;
    validTo: string | null;
    scopeType: GraphScopeType;
    scopeId: string;
    projectName?: string;
    hop: 1 | 2;
  }>;
}

export async function queryKnowledgeGraph(params: {
  userId: string;
  query: string;
  projectIds?: string[];
  includeHistory?: boolean;
  hops?: 1 | 2;
  limit?: number;
  /** When false (automatic per-turn recall), never pull entities from unrelated other projects (prio 2). */
  allowOtherProjects?: boolean;
}): Promise<GraphQueryResult> {
  const { userId, query, projectIds = [], includeHistory = false, hops = 1, allowOtherProjects = true } = params;
  const limit = Math.max(1, Math.min(25, Math.floor(params.limit ?? 12)));
  if (!userId || !String(query || '').trim()) return { entities: [], edges: [] };

  try {
    await ensureGraphTables();
  } catch {
    return { entities: [], edges: [] };
  }

  const candidates = extractQueryEntityCandidates(query);
  if (!candidates.length) return { entities: [], edges: [] };

  // SOTA length-dependent Postgres entity linking:
  //   - <= 3 chars: exact normalized_name or alias match ONLY (acronyms like RBC, AWS)
  //   - >= 4 chars or multi-word: POSIX word-boundary regex `\m<tok>\M` (eliminates
  //     substring false positives like `%house%` -> "warehouse" or `%for%` -> "Salesforce").
  const boundaryRegexes = candidates
    .filter((c) => c.includes(' ') || c.length >= 4)
    .map((c) => `\\m${escapePostgresRegex(c)}\\M`);
  const cleanProjects = [...new Set(projectIds.filter(Boolean))];

  // Scope boundary: even when `allowOtherProjects === true`, exclude archived,
  // User Space, and `crossProjectMemory: false` projects!
  let allowedProjects = cleanProjects;
  if (allowOtherProjects) {
    const ownedActiveEnabled = await ownedProjectIds(userId, { excludeUserSpace: true }).catch(() => []);
    allowedProjects = [...new Set([...cleanProjects, ...ownedActiveEnabled])];
  }

  // Note: `scope_id = ANY('{}'::text[])` evaluates cleanly to FALSE in Postgres,
  // keeping $1..$N parameter numbering contiguous with zero unused-param gaps.
  const seedScopeClause = `AND ((scope_type = 'project' AND scope_id = ANY($4::text[])) OR scope_type = 'user')`;
  const edgeScopeClause = `AND ((e.scope_type = 'project' AND e.scope_id = ANY($3::text[])) OR e.scope_type = 'user')`;

  const seedParams: unknown[] = [userId, candidates, cleanProjects, allowedProjects];
  if (boundaryRegexes.length > 0) seedParams.push(boundaryRegexes);

  // Scope priority: current project chain (0) > user scope (1) > other allowed projects (2)
  const rawMatchedEntities = await prisma.$queryRawUnsafe<Array<{
    id: string;
    canonical_name: string;
    entity_type: string;
    scope_type: GraphScopeType;
    scope_id: string;
    aliases: string[];
    prio: number;
  }>>(
    `SELECT id, canonical_name, entity_type, scope_type, scope_id, aliases,
            CASE
              WHEN scope_type = 'project' AND scope_id = ANY($3::text[]) THEN 0
              WHEN scope_type = 'user' THEN 1
              ELSE 2
            END AS prio
     FROM digby_memory_entities
     WHERE user_id = $1
       ${seedScopeClause}
       AND (
         normalized_name = ANY($2::text[])
         ${boundaryRegexes.length > 0 ? 'OR EXISTS (SELECT 1 FROM unnest($5::text[]) rx WHERE normalized_name ~* rx)' : ''}
         OR aliases && $2::text[]
       )
     ORDER BY prio ASC, updated_at DESC
     LIMIT 10`,
    ...seedParams,
  );

  // Post-filter length disparity: a short single-word partial match should not link
  // to a long unrelated sentence-like entity name.
  const candSet = new Set(candidates);
  const multiWordCands = candidates.filter((c) => c.includes(' '));
  const matchedEntities = rawMatchedEntities.filter((e) => {
    const norm = normalizeEntityName(e.canonical_name);
    if (candSet.has(norm)) return true;
    const aliases = Array.isArray(e.aliases) ? e.aliases : [];
    if (aliases.some((a) => candSet.has(normalizeEntityName(a)))) return true;
    if (multiWordCands.some((mc) => norm.includes(mc))) return true;
    const words = norm.split(' ').filter(Boolean);
    if (words.length <= 5) return true;
    const bestTokLen = candidates
      .filter((c) => !c.includes(' ') && words.includes(c))
      .reduce((max, c) => Math.max(max, c.length), 0);
    return bestTokLen / Math.max(1, norm.length) >= 0.25;
  });

  if (!matchedEntities.length) return { entities: [], edges: [] };

  // Homonym disambiguation: if an entity name matched in the current project (prio 0),
  // suppress same-named matches from OTHER unrelated projects (prio 2).
  const inProjectNames = new Set(
    matchedEntities.filter((e) => e.prio === 0).map((e) => normalizeEntityName(e.canonical_name)),
  );
  const disambiguated = matchedEntities.filter(
    (e) => e.prio < 2 || !inProjectNames.has(normalizeEntityName(e.canonical_name)),
  );

  const seedIds = disambiguated.map((e) => e.id);
  const historyClause = includeHistory ? '' : 'AND e.valid_to IS NULL';

  // 1-hop incoming & outgoing edges (strictly scope-filtered)
  const hop1Rows = await prisma.$queryRawUnsafe<Array<{
    id: string;
    subject_id: string;
    subject_name: string;
    predicate: string;
    object_id: string | null;
    object_name: string | null;
    object_literal: string | null;
    fact_text: string;
    confidence: number;
    valid_from: Date;
    valid_to: Date | null;
    scope_type: GraphScopeType;
    scope_id: string;
  }>>(
    `SELECT e.id, e.subject_id, s.canonical_name AS subject_name, e.predicate,
            e.object_id, o.canonical_name AS object_name, e.object_literal,
            e.fact_text, e.confidence, e.valid_from, e.valid_to, e.scope_type, e.scope_id
     FROM digby_memory_edges e
     JOIN digby_memory_entities s ON s.id = e.subject_id
     LEFT JOIN digby_memory_entities o ON o.id = e.object_id
     WHERE e.user_id = $1
       AND (e.subject_id = ANY($2::text[]) OR e.object_id = ANY($2::text[]))
       ${edgeScopeClause}
       ${historyClause}
     ORDER BY (e.valid_to IS NULL) DESC,
              CASE WHEN e.scope_type = 'project' AND e.scope_id = ANY($4::text[]) THEN 0 WHEN e.scope_type = 'user' THEN 1 ELSE 2 END ASC,
              e.confidence DESC, e.valid_from DESC
     LIMIT $5`,
    userId,
    seedIds,
    allowedProjects,
    cleanProjects,
    limit,
  );

  const edges: GraphQueryResult['edges'] = hop1Rows.map((r) => ({
    id: r.id,
    subject: r.subject_name,
    predicate: r.predicate,
    object: r.object_name || r.object_literal || '',
    factText: r.fact_text,
    confidence: Number(r.confidence || 0.85),
    validFrom: new Date(r.valid_from).toISOString().slice(0, 10),
    validTo: r.valid_to ? new Date(r.valid_to).toISOString().slice(0, 10) : null,
    scopeType: r.scope_type,
    scopeId: r.scope_id,
    hop: 1,
  }));

  // Optional 2-hop expansion via linked entity neighbors (enforcing the SAME scope boundary!)
  if (hops === 2 && edges.length < limit) {
    const seedSet = new Set(seedIds);
    const neighborIds = Array.from(
      new Set(
        hop1Rows
          .flatMap((r) => [r.subject_id, r.object_id].filter((x): x is string => !!x && !seedSet.has(x))),
      ),
    ).slice(0, 8);

    if (neighborIds.length > 0) {
      const seenEdgeIds = new Set(edges.map((e) => e.id));
      const hop2Rows = await prisma.$queryRawUnsafe<typeof hop1Rows>(
        `SELECT e.id, e.subject_id, s.canonical_name AS subject_name, e.predicate,
                e.object_id, o.canonical_name AS object_name, e.object_literal,
                e.fact_text, e.confidence, e.valid_from, e.valid_to, e.scope_type, e.scope_id
         FROM digby_memory_edges e
         JOIN digby_memory_entities s ON s.id = e.subject_id
         LEFT JOIN digby_memory_entities o ON o.id = e.object_id
         WHERE e.user_id = $1
           AND (e.subject_id = ANY($2::text[]) OR e.object_id = ANY($2::text[]))
           ${edgeScopeClause}
           ${historyClause}
         ORDER BY (e.valid_to IS NULL) DESC, e.confidence DESC, e.valid_from DESC
         LIMIT $4`,
        userId,
        neighborIds,
        allowedProjects,
        Math.max(1, limit - edges.length),
      );
      for (const r of hop2Rows) {
        if (seenEdgeIds.has(r.id)) continue;
        seenEdgeIds.add(r.id);
        edges.push({
          id: r.id,
          subject: r.subject_name,
          predicate: r.predicate,
          object: r.object_name || r.object_literal || '',
          factText: r.fact_text,
          confidence: Number(r.confidence || 0.85),
          validFrom: new Date(r.valid_from).toISOString().slice(0, 10),
          validTo: r.valid_to ? new Date(r.valid_to).toISOString().slice(0, 10) : null,
          scopeType: r.scope_type,
          scopeId: r.scope_id,
          hop: 2,
        });
      }
    }
  }

  // Attach source project names on cross-project edges so callers/models always attribute them accurately.
  const cleanSet = new Set(cleanProjects);
  const foreignProjectIds = [...new Set(edges.filter((e) => e.scopeType === 'project' && !cleanSet.has(e.scopeId)).map((e) => e.scopeId))];
  if (foreignProjectIds.length > 0 && typeof (prisma as any)?.crossModelProject?.findMany === 'function') {
    try {
      const projs = await (prisma as any).crossModelProject.findMany({
        where: { id: { in: foreignProjectIds } },
        select: { id: true, name: true },
      });
      const nameById = new Map<string, string>((projs || []).map((p: any) => [String(p.id), String(p.name)]));
      for (const e of edges) {
        if (e.scopeType === 'project' && !cleanSet.has(e.scopeId)) {
          const pname = nameById.get(e.scopeId);
          if (pname) e.projectName = pname;
        }
      }
    } catch { /* non-fatal */ }
  }

  return {
    entities: disambiguated.map((e) => ({
      id: e.id,
      name: e.canonical_name,
      type: e.entity_type,
      scopeType: e.scope_type,
      scopeId: e.scope_id,
      aliases: Array.isArray(e.aliases) ? e.aliases : [],
    })),
    edges,
  };
}

/**
 * Permanently wipe ALL Knowledge Graph entities & edges for a user (GDPR account purge & Clear Memory).
 */
export async function clearUserGraph(userId: string): Promise<void> {
  if (!userId) return;
  try {
    const probe = await prisma.$queryRawUnsafe<Array<{ e: string | null; r: string | null }>>(
      `SELECT to_regclass('digby_memory_entities')::text AS e, to_regclass('digby_memory_edges')::text AS r`
    ).catch(() => []);
    if (probe[0]?.r) {
      await prisma.$executeRawUnsafe(`DELETE FROM digby_memory_edges WHERE user_id = $1`, userId);
    }
    if (probe[0]?.e) {
      await prisma.$executeRawUnsafe(`DELETE FROM digby_memory_entities WHERE user_id = $1`, userId);
    }
    invalidateTopEntityCache(userId);
  } catch (err: any) {
    logger.warn(`knowledge-graph: clearUserGraph failed (non-fatal): ${err?.message ?? err}`);
  }
}

/**
 * Permanently wipe ALL Knowledge Graph entities & edges scoped to a deleted project.
 */
export async function clearProjectGraph(projectId: string): Promise<void> {
  if (!projectId) return;
  try {
    const probe = await prisma.$queryRawUnsafe<Array<{ e: string | null; r: string | null }>>(
      `SELECT to_regclass('digby_memory_entities')::text AS e, to_regclass('digby_memory_edges')::text AS r`
    ).catch(() => []);
    if (probe[0]?.r) {
      await prisma.$executeRawUnsafe(
        `DELETE FROM digby_memory_edges WHERE scope_type = 'project' AND scope_id = $1`,
        projectId,
      );
    }
    if (probe[0]?.e) {
      await prisma.$executeRawUnsafe(
        `DELETE FROM digby_memory_entities WHERE scope_type = 'project' AND scope_id = $1`,
        projectId,
      );
    }
    topEntityCache.clear();
  } catch (err: any) {
    logger.warn(`knowledge-graph: clearProjectGraph failed (non-fatal): ${err?.message ?? err}`);
  }
}

/**
 * Format active knowledge-graph facts for injection into `turnVolatileContext`.
 * Time-boxed (default 800ms), zero LLM calls, returns `''` on miss/timeout/error.
 */
export async function recallGraphContextForTurn(params: {
  userId: string;
  query: string;
  projectIds?: string[];
  sharedRestricted?: boolean;
  allowOtherProjects?: boolean;
  timeoutMs?: number;
}): Promise<string> {
  if (!params.userId || params.sharedRestricted) return '';
  const q = String(params.query || '').trim();
  if (q.length < 4) return '';

  const timeoutMs = params.timeoutMs ?? 800;
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    const res = await Promise.race<GraphQueryResult | null>([
      queryKnowledgeGraph({
        userId: params.userId,
        query: q,
        projectIds: params.projectIds,
        includeHistory: false,
        hops: 1,
        limit: 8,
        allowOtherProjects: params.allowOtherProjects === true,
      }),
      new Promise<null>((resolve) => {
        timer = setTimeout(() => resolve(null), timeoutMs);
        timer.unref?.();
      }),
    ]);
    if (!res || !res.edges.length) return '';

    const lines = res.edges.map((e) => {
      const scopeTag = e.scopeType === 'project'
        ? (e.projectName ? `project: ${e.projectName}` : 'project')
        : 'user';
      return `- [${scopeTag}, since ${e.validFrom}] ${e.factText}`;
    });
    return [
      '[KNOWLEDGE GRAPH — ACTIVE ENTITY FACTS]',
      ...lines,
      '[/KNOWLEDGE GRAPH]',
    ].join('\n');
  } catch {
    return '';
  } finally {
    if (timer) clearTimeout(timer);
  }
}

/**
 * Top active entities in scope (60s-cached) for the Tier-0 Memory TOC.
 * When `projectOnly` is true (default for Tier-0 TOC), returns ONLY active
 * entities scoped to `projectIds` — never dumps global `user`-scope entities
 * into unrelated plain chats.
 */
export async function listTopScopeEntities(params: {
  userId: string;
  projectIds?: string[];
  limit?: number;
  projectOnly?: boolean;
}): Promise<Array<{ name: string; type: string }>> {
  const { userId, projectIds = [], limit = 10, projectOnly = false } = params;
  if (!userId) return [];
  const cleanProjects = projectIds.filter(Boolean);
  if (projectOnly && cleanProjects.length === 0) return [];
  const cacheKey = `${userId}:${cleanProjects.join(',')}:${limit}:${projectOnly ? 'proj' : 'all'}`;
  const cached = topEntityCache.get(cacheKey);
  if (cached && Date.now() - cached.at < TOP_ENTITY_CACHE_TTL_MS) {
    return cached.entities;
  }

  try {
    await ensureGraphTables();
    const scopeClause = projectOnly
      ? `(e.scope_type = 'project' AND e.scope_id = ANY($2::text[]))`
      : `((e.scope_type = 'project' AND e.scope_id = ANY($2::text[])) OR e.scope_type = 'user')`;
    const rows = await prisma.$queryRawUnsafe<Array<{ canonical_name: string; entity_type: string }>>(
      `SELECT e.canonical_name, e.entity_type
       FROM digby_memory_entities e
       WHERE e.user_id = $1
         AND ${scopeClause}
         AND EXISTS (
           SELECT 1 FROM digby_memory_edges ed
           WHERE ed.user_id = e.user_id
             AND ed.valid_to IS NULL
             AND (ed.subject_id = e.id OR ed.object_id = e.id)
         )
       ORDER BY
         CASE WHEN e.scope_type = 'project' AND e.scope_id = ANY($2::text[]) THEN 0 ELSE 1 END ASC,
         e.updated_at DESC
       LIMIT $3`,
      userId,
      cleanProjects,
      limit,
    );
    const entities = rows
      .filter((r) => !isLowValueGraphEntityName(r.canonical_name))
      .map((r) => ({ name: r.canonical_name, type: r.entity_type }));
    setTopEntityCache(cacheKey, entities);
    return entities;
  } catch {
    return [];
  }
}

// ── Background Entity/Triple Extractor (Wired into memory.graph.ts) ──────────

/**
 * Parse strict JSON triple output from the utility LLM. Pure & exported for tests.
 */
export function parseExtractedGraphTriples(raw: string): GraphTripleInput[] {
  if (!raw || typeof raw !== 'string') return [];
  const trimmed = raw.trim().replace(/^```(?:json)?\s*/i, '').replace(/\s*```$/i, '').trim();
  const start = trimmed.indexOf('[');
  const end = trimmed.lastIndexOf(']');
  if (start === -1 || end <= start) return [];
  try {
    const parsed = JSON.parse(trimmed.slice(start, end + 1));
    if (!Array.isArray(parsed)) return [];
    const out: GraphTripleInput[] = [];
    for (const item of parsed.slice(0, 6)) {
      if (!item || typeof item !== 'object') continue;
      const subject = String((item as any).subject || '').trim();
      const predicate = String((item as any).predicate || '').trim();
      const object = String((item as any).object || '').trim();
      if (subject.length < 2 || predicate.length < 2 || object.length < 1) continue;
      out.push({
        subject,
        subjectType: typeof (item as any).subjectType === 'string' ? (item as any).subjectType : undefined,
        predicate,
        object,
        objectType: typeof (item as any).objectType === 'string' ? (item as any).objectType : null,
        factText: typeof (item as any).factText === 'string' ? (item as any).factText : undefined,
        supersedes: (item as any).supersedes === true,
      });
    }
    return out;
  } catch {
    return [];
  }
}

/**
 * Best-effort background extraction of durable entity-relationship triples from
 * a finished human conversation exchange. Never throws.
 *
 * Phase 4 SOTA scoping: automatic background KG extraction runs ONLY inside real
 * project folders (`projectId && !skipProjectState`). Plain / User Space chats
 * handle everyday general questions ("what does charity X do?", "flat iron
 * comparison") whose one-off subjects must NOT pollute a global user-scope graph.
 */
export async function extractAndUpsertGraphFromExchange(params: {
  userId: string;
  projectId: string | null;
  chatId: string | null;
  userMessage: string;
  synthesis: string;
  skipProjectState?: boolean;
}): Promise<{ stored: number; superseded: number }> {
  const { userId, projectId, chatId, userMessage, synthesis, skipProjectState } = params;
  if (!userId) return { stored: 0, superseded: 0 };
  if (!projectId || skipProjectState) {
    return { stored: 0, superseded: 0 };
  }
  if ((userMessage || '').trim().length < 20 || (synthesis || '').trim().length < 160) {
    return { stored: 0, superseded: 0 };
  }

  try {
    const { utilityChat } = await import('../../../utils/utility-llm');
    const prompt = `Extract up to 6 durable PROJECT entity-relationship facts from this conversation exchange.
Only extract concrete, long-lived facts about named people, companies, organizations, systems, models, deals, prices, decisions, or locations that belong to this project.
STRICT EXCLUSIONS — return [] if the exchange is only about:
- One-off general questions, consumer shopping, product comparisons, or third-party review websites
- Casual mentions of an external organization/charity/brand the user merely asked about (NEVER infer ownership, employment, or affiliation unless the user explicitly states "my company / I own / I work at")
- Generic subjects like "User", "Assistant", or sentence-length titles
- Generic advice, temporary chatter, secrets/passwords/API keys, or vague statements
- Tombstones or retraction notes about a preference/fact being removed, deleted, or forgotten — NEVER record what was deleted
If the exchange states a CHANGE or UPDATE to an earlier status/price/role/decision, set "supersedes": true.

User: ${userMessage.slice(0, 1200)}
Assistant: ${synthesis.slice(0, 1800)}

Return ONLY a JSON array (or [] if none). Each item:
{"subject":"Short Canonical Name","subjectType":"person|organization|company|project|product|system|model|location|deal|concept","predicate":"snake_case_relation","object":"Value or Target Entity","objectType":"optional entity type if object is a named entity else null","factText":"One concise sentence","supersedes":false}`;

    const raw = await utilityChat([{ role: 'user', content: prompt }], {
      maxTokens: 480,
      temperature: 0.1,
      timeout: 12000,
    });
    const triples = parseExtractedGraphTriples(raw);
    if (!triples.length) return { stored: 0, superseded: 0 };

    const res = await upsertGraphTriples({
      userId,
      scopeType: 'project',
      scopeId: projectId,
      triples,
      sourceChatId: chatId,
    });
    if (res.stored > 0) {
      logger.debug(`KnowledgeGraph: stored ${res.stored} edge(s) (${res.superseded} superseded) for project:${projectId}`);
    }
    return { stored: res.stored, superseded: res.superseded };
  } catch (err: any) {
    logger.debug(`KnowledgeGraph: background extraction skipped (${err?.message || String(err)})`);
    return { stored: 0, superseded: 0 };
  }
}

// ── Sleep-Time Hygiene (Phase 4 SOTA — Rejection Scrub + Ephemeral Prune) ────

/**
 * Build a Postgres POSIX regex pattern for a rejection keyword.
 * Uses word boundaries (`\y...\y`) for Latin/ASCII alphanumeric tokens so short
 * words like `cat` or `art` never collaterally purge `category` or `party`,
 * while matching non-Latin space-less scripts (CJK/Thai/etc.) verbatim. Pure.
 */
export function buildPgKeywordRegex(keyword: string): string {
  const k = String(keyword ?? '').trim().toLowerCase();
  if (!k) return '';
  const escaped = k.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const startsAsciiWord = /^[a-z0-9]/.test(k);
  const endsAsciiWord = /[a-z0-9]$/.test(k);
  const pluralTail = /^[a-z]{4,}$/.test(k) && !k.endsWith('s') ? 's?' : '';
  return `${startsAsciiWord ? '\\y' : ''}${escaped}${pluralTail}${endsAsciiWord ? '\\y' : ''}`;
}

/**
 * Hard-delete active/historical edges and orphaned `user`-scope or edge-linked
 * `project`-scope entities matching any of the user's rejected/forgotten
 * keywords using word-boundary POSIX regex matching (never naive substring
 * `STRPOS`, which collaterally deleted unrelated words). Strictly scoped to `userId`.
 */
export async function purgeRejectedGraphEntities(
  userId: string,
  rejectionKeywords: Set<string> | ReadonlyArray<string>,
): Promise<{ expiredEdges: number; deletedEntities: number }> {
  if (!userId || !rejectionKeywords) {
    return { expiredEdges: 0, deletedEntities: 0 };
  }
  try {
    await ensureGraphTables();
    const patterns = Array.from(rejectionKeywords)
      .map((kw) => kw.trim().toLowerCase())
      .filter((kw) => kw.length >= 3)
      .slice(0, 40)
      .map(buildPgKeywordRegex)
      .filter(Boolean);
    if (!patterns.length) return { expiredEdges: 0, deletedEntities: 0 };

    const deletedEdges = await prisma.$queryRawUnsafe<Array<{ id: string; subject_id?: string | null; object_id?: string | null }>>(
      `DELETE FROM digby_memory_edges e
       WHERE e.user_id = $1
         AND (
           EXISTS (
             SELECT 1 FROM unnest($2::text[]) AS pat
             WHERE LOWER(e.fact_text) ~ pat
                OR LOWER(COALESCE(e.object_literal, '')) ~ pat
           )
           OR EXISTS (
             SELECT 1 FROM digby_memory_entities s
             WHERE s.id = e.subject_id AND s.user_id = $1
               AND EXISTS (
                 SELECT 1 FROM unnest($2::text[]) AS pat
                 WHERE LOWER(s.canonical_name) ~ pat
               )
           )
           OR EXISTS (
             SELECT 1 FROM digby_memory_entities o
             WHERE o.id = e.object_id AND o.user_id = $1
               AND EXISTS (
                 SELECT 1 FROM unnest($2::text[]) AS pat
                 WHERE LOWER(o.canonical_name) ~ pat
               )
           )
         )
       RETURNING e.id, e.subject_id, e.object_id`,
      userId,
      patterns,
    );

    const touchedEntityIds = Array.from(new Set(
      (Array.isArray(deletedEdges) ? deletedEdges : [])
        .flatMap((e) => [e?.subject_id, e?.object_id])
        .filter((id): id is string => typeof id === 'string' && id.length > 0),
    ));

    const deleted = await prisma.$queryRawUnsafe<Array<{ id: string }>>(
      `DELETE FROM digby_memory_entities ent
       WHERE ent.user_id = $1
         AND (
           (
             ent.scope_type = 'user'
             AND (
               EXISTS (
                 SELECT 1 FROM unnest($2::text[]) AS pat
                 WHERE LOWER(ent.canonical_name) ~ pat
               )
               OR NOT EXISTS (
                 SELECT 1 FROM digby_memory_edges ed
                 WHERE ed.user_id = ent.user_id
                   AND (ed.subject_id = ent.id OR ed.object_id = ent.id)
               )
             )
           )
           OR (
             ent.scope_type = 'project'
             AND ent.id = ANY($3::text[])
             AND NOT EXISTS (
               SELECT 1 FROM digby_memory_edges ed
               WHERE ed.user_id = ent.user_id
                 AND (ed.subject_id = ent.id OR ed.object_id = ent.id)
             )
           )
         )
       RETURNING ent.id`,
      userId,
      patterns,
      touchedEntityIds,
    );

    if (deletedEdges.length > 0 || deleted.length > 0) {
      invalidateTopEntityCache(userId);
      void import('./memory-toc.service')
        .then((m) => m.invalidateMemoryTocCacheForUser?.(userId))
        .catch(() => undefined);
    }
    return { expiredEdges: deletedEdges.length, deletedEntities: deleted.length };
  } catch {
    return { expiredEdges: 0, deletedEntities: 0 };
  }
}

/**
 * Remove noisy `user`-scope graph entries created by pre-Phase-4 plain-chat
 * auto-extraction plus any low-value/generic entities (`User`, product
 * comparison titles, orphaned entities with zero active edges). Preserves
 * legitimate `project`-scope entities and their active edges.
 */
export async function pruneEphemeralUserGraphEntities(
  userId: string,
): Promise<{ deletedEdges: number; deletedEntities: number }> {
  if (!userId) return { deletedEdges: 0, deletedEntities: 0 };
  try {
    await ensureGraphTables();
    // 1. Remove user-scope edges & entities (plain-chat auto-extraction pollution).
    const delUserEdges = await prisma.$queryRawUnsafe<Array<{ id: string }>>(
      `DELETE FROM digby_memory_edges WHERE user_id = $1 AND scope_type = 'user' RETURNING id`,
      userId,
    );
    const delUserEnts = await prisma.$queryRawUnsafe<Array<{ id: string }>>(
      `DELETE FROM digby_memory_entities WHERE user_id = $1 AND scope_type = 'user' RETURNING id`,
      userId,
    );

    // 2. Also inspect project-scope entities for low-value names ("User", >65-char titles, comparisons).
    const projEnts = await prisma.$queryRawUnsafe<Array<{ id: string; canonical_name: string }>>(
      `SELECT id, canonical_name FROM digby_memory_entities WHERE user_id = $1 AND scope_type = 'project'`,
      userId,
    );
    const badIds = projEnts.filter((e) => isLowValueGraphEntityName(e.canonical_name)).map((e) => e.id);
    let delBadEdges = 0;
    let delBadEnts = 0;
    if (badIds.length > 0) {
      const r1 = await prisma.$queryRawUnsafe<Array<{ id: string }>>(
        `DELETE FROM digby_memory_edges WHERE user_id = $1 AND (subject_id = ANY($2::text[]) OR object_id = ANY($2::text[])) RETURNING id`,
        userId,
        badIds,
      );
      const r2 = await prisma.$queryRawUnsafe<Array<{ id: string }>>(
        `DELETE FROM digby_memory_entities WHERE user_id = $1 AND id = ANY($2::text[]) RETURNING id`,
        userId,
        badIds,
      );
      delBadEdges = r1.length;
      delBadEnts = r2.length;
    }

    if (delUserEdges.length + delUserEnts.length + delBadEdges + delBadEnts > 0) {
      invalidateTopEntityCache(userId);
    }
    return {
      deletedEdges: delUserEdges.length + delBadEdges,
      deletedEntities: delUserEnts.length + delBadEnts,
    };
  } catch {
    return { deletedEdges: 0, deletedEntities: 0 };
  }
}

// ── Memory Studio Management (G14 — User-Scoped List & Expire) ───────────────

export interface StudioGraphEntity {
  id: string;
  canonicalName: string;
  entityType: string;
  scopeType: GraphScopeType;
  scopeId: string;
  aliases: string[];
  summary: string | null;
  updatedAt: string;
  activeEdgeCount: number;
}

export interface StudioGraphEdge {
  id: string;
  subjectId: string;
  subjectName: string;
  subjectType: string;
  predicate: string;
  objectId: string | null;
  objectName: string;
  factText: string;
  confidence: number;
  validFrom: string;
  validUntil: string | null;
  scopeType: GraphScopeType;
  scopeId: string;
  sourceChatId: string | null;
}

export interface StudioKnowledgeGraphResult {
  entities: StudioGraphEntity[];
  edges: StudioGraphEdge[];
}

function escapeSqlLike(raw: string): string {
  return raw.replace(/[\\%_]/g, (c) => `\\${c}`);
}

/**
 * List a user's bi-temporal knowledge-graph entities & edges for Memory Studio.
 * Strictly scoped to `userId`; optional `q` filters across entity names,
 * predicates, objects, and fact text using escaped ILIKE patterns.
 */
export async function listUserKnowledgeGraph(params: {
  userId: string;
  q?: string;
  includeExpired?: boolean;
  limit?: number;
}): Promise<StudioKnowledgeGraphResult> {
  const { userId, includeExpired = false } = params;
  if (!userId) return { entities: [], edges: [] };
  const limit = Math.max(1, Math.min(100, Math.floor(params.limit ?? 60)));
  const search = String(params.q || '').trim().slice(0, 120);
  const likePat = search ? `%${escapeSqlLike(search)}%` : null;

  await ensureGraphTables();

  const activeClause = includeExpired ? '' : 'AND e.valid_to IS NULL';
  const edgeRows = likePat
    ? await prisma.$queryRawUnsafe<Array<{
        id: string;
        subject_id: string;
        subject_name: string;
        subject_type: string;
        predicate: string;
        object_id: string | null;
        object_name: string | null;
        object_literal: string | null;
        fact_text: string;
        confidence: number;
        valid_from: Date;
        valid_to: Date | null;
        scope_type: GraphScopeType;
        scope_id: string;
        source_chat_id: string | null;
      }>>(
        `SELECT e.id, e.subject_id, s.canonical_name AS subject_name, s.entity_type AS subject_type,
                e.predicate, e.object_id, o.canonical_name AS object_name, e.object_literal,
                e.fact_text, e.confidence, e.valid_from, e.valid_to, e.scope_type, e.scope_id, e.source_chat_id
         FROM digby_memory_edges e
         JOIN digby_memory_entities s ON s.id = e.subject_id AND s.user_id = e.user_id
         LEFT JOIN digby_memory_entities o ON o.id = e.object_id AND o.user_id = e.user_id
         WHERE e.user_id = $1
           ${activeClause}
           AND (
             s.canonical_name ILIKE $2 ESCAPE '\\'
             OR COALESCE(o.canonical_name, e.object_literal, '') ILIKE $2 ESCAPE '\\'
             OR e.predicate ILIKE $2 ESCAPE '\\'
             OR e.fact_text ILIKE $2 ESCAPE '\\'
           )
         ORDER BY (e.valid_to IS NULL) DESC, e.valid_from DESC, e.confidence DESC
         LIMIT $3`,
        userId,
        likePat,
        limit,
      )
    : await prisma.$queryRawUnsafe<Array<{
        id: string;
        subject_id: string;
        subject_name: string;
        subject_type: string;
        predicate: string;
        object_id: string | null;
        object_name: string | null;
        object_literal: string | null;
        fact_text: string;
        confidence: number;
        valid_from: Date;
        valid_to: Date | null;
        scope_type: GraphScopeType;
        scope_id: string;
        source_chat_id: string | null;
      }>>(
        `SELECT e.id, e.subject_id, s.canonical_name AS subject_name, s.entity_type AS subject_type,
                e.predicate, e.object_id, o.canonical_name AS object_name, e.object_literal,
                e.fact_text, e.confidence, e.valid_from, e.valid_to, e.scope_type, e.scope_id, e.source_chat_id
         FROM digby_memory_edges e
         JOIN digby_memory_entities s ON s.id = e.subject_id AND s.user_id = e.user_id
         LEFT JOIN digby_memory_entities o ON o.id = e.object_id AND o.user_id = e.user_id
         WHERE e.user_id = $1
           ${activeClause}
         ORDER BY (e.valid_to IS NULL) DESC, e.valid_from DESC, e.confidence DESC
         LIMIT $2`,
        userId,
        limit,
      );

  const edges: StudioGraphEdge[] = edgeRows.map((r) => ({
    id: r.id,
    subjectId: r.subject_id,
    subjectName: r.subject_name,
    subjectType: r.subject_type || 'concept',
    predicate: r.predicate,
    objectId: r.object_id,
    objectName: r.object_name || r.object_literal || '',
    factText: r.fact_text,
    confidence: Number(r.confidence || 0.85),
    validFrom: new Date(r.valid_from).toISOString(),
    validUntil: r.valid_to ? new Date(r.valid_to).toISOString() : null,
    scopeType: r.scope_type,
    scopeId: r.scope_id,
    sourceChatId: r.source_chat_id ?? null,
  }));

  const referencedEntityIds = Array.from(
    new Set(edges.flatMap((e) => [e.subjectId, e.objectId].filter((x): x is string => !!x))),
  );

  const entityRows = likePat
    ? await prisma.$queryRawUnsafe<Array<{
        id: string;
        canonical_name: string;
        entity_type: string;
        scope_type: GraphScopeType;
        scope_id: string;
        aliases: string[];
        summary: string | null;
        updated_at: Date;
        active_edge_count: number;
      }>>(
        `SELECT ent.id, ent.canonical_name, ent.entity_type, ent.scope_type, ent.scope_id,
                ent.aliases, ent.summary, ent.updated_at,
                COUNT(ed.id)::int AS active_edge_count
         FROM digby_memory_entities ent
         LEFT JOIN digby_memory_edges ed
           ON ed.user_id = ent.user_id
          AND ed.valid_to IS NULL
          AND (ed.subject_id = ent.id OR ed.object_id = ent.id)
         WHERE ent.user_id = $1
           AND (
             ent.canonical_name ILIKE $2 ESCAPE '\\'
             OR ent.entity_type ILIKE $2 ESCAPE '\\'
             OR ent.id = ANY($3::text[])
           )
         GROUP BY ent.id
         ORDER BY active_edge_count DESC, ent.updated_at DESC
         LIMIT 100`,
        userId,
        likePat,
        referencedEntityIds,
      )
    : await prisma.$queryRawUnsafe<Array<{
        id: string;
        canonical_name: string;
        entity_type: string;
        scope_type: GraphScopeType;
        scope_id: string;
        aliases: string[];
        summary: string | null;
        updated_at: Date;
        active_edge_count: number;
      }>>(
        `SELECT ent.id, ent.canonical_name, ent.entity_type, ent.scope_type, ent.scope_id,
                ent.aliases, ent.summary, ent.updated_at,
                COUNT(ed.id)::int AS active_edge_count
         FROM digby_memory_entities ent
         LEFT JOIN digby_memory_edges ed
           ON ed.user_id = ent.user_id
          AND ed.valid_to IS NULL
          AND (ed.subject_id = ent.id OR ed.object_id = ent.id)
         WHERE ent.user_id = $1
         GROUP BY ent.id
         ORDER BY active_edge_count DESC, ent.updated_at DESC
         LIMIT 100`,
        userId,
      );

  const entities: StudioGraphEntity[] = entityRows.map((r) => ({
    id: r.id,
    canonicalName: r.canonical_name,
    entityType: r.entity_type || 'concept',
    scopeType: r.scope_type,
    scopeId: r.scope_id,
    aliases: Array.isArray(r.aliases) ? r.aliases : [],
    summary: r.summary ?? null,
    updatedAt: new Date(r.updated_at).toISOString(),
    activeEdgeCount: Number(r.active_edge_count || 0),
  }));

  return { entities, edges };
}

/**
 * Bi-temporally expire/invalidate one active knowledge-graph edge owned by `userId`.
 * Strictly scoped to `user_id = $2` so a caller can never mutate another user's edge.
 */
export async function expireUserKnowledgeGraphEdge(
  userId: string,
  edgeId: string,
): Promise<{ ok: true; edgeId: string; validUntil: string } | { ok: false; reason: 'not_found' }> {
  if (!userId || !edgeId) return { ok: false, reason: 'not_found' };
  await ensureGraphTables();

  const rows = await prisma.$queryRawUnsafe<Array<{ id: string; valid_to: Date }>>(
    `UPDATE digby_memory_edges
     SET valid_to = now()
     WHERE id = $1 AND user_id = $2 AND valid_to IS NULL
     RETURNING id, valid_to`,
    edgeId,
    userId,
  );
  if (!rows.length) {
    return { ok: false, reason: 'not_found' };
  }
  // Wave-10 P2-3: prune orphaned user-scope entities left with zero active edges
  // and immediately invalidate both topEntityCache and Tier-0 Memory TOC cache.
  await prisma.$executeRawUnsafe(
    `DELETE FROM digby_memory_entities ent
     WHERE ent.user_id = $1
       AND ent.scope_type = 'user'
       AND NOT EXISTS (
         SELECT 1 FROM digby_memory_edges ed
         WHERE ed.user_id = ent.user_id
           AND ed.valid_to IS NULL
           AND (ed.subject_id = ent.id OR ed.object_id = ent.id)
       )`,
    userId,
  ).catch(() => undefined);
  invalidateTopEntityCache(userId);
  void import('./memory-toc.service')
    .then((m) => m.invalidateMemoryTocCacheForUser?.(userId))
    .catch(() => undefined);
  return {
    ok: true,
    edgeId: rows[0].id,
    validUntil: new Date(rows[0].valid_to).toISOString(),
  };
}

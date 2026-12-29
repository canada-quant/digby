/**
 * Public Skills Hub catalog, safe live GitHub SKILL.md search, and non-mutating
 * remote URL security preview (`Account → Skills → Discover`).
 *
 * Security invariants:
 *   - All remote fetches delegate to `skill-url-import.ts` (`fetchAndVerifySkillFromUrl`),
 *     enforcing HTTPS-only, allowlisted hosts (`agentskills.io`, `github.com`,
 *     `raw.githubusercontent.com`, `gist.githubusercontent.com`), port 443/default,
 *     SSRF/private-IP blocking, and a streaming 64 KB cap.
 *   - Previews ALWAYS run `redactInboundSecrets` + `scanSkill` and NEVER persist.
 *   - Offline / air-gapped self-host instances always have the curated catalog
 *     locally; live GitHub discovery fails open gracefully if rate-limited or
 *     unreachable.
 */

import { redactInboundSecrets } from '../platform/secret-scan';
import { scanResultDto, type ScanSummaryDto } from './skill-scan-records';
import { fetchAndVerifySkillFromUrl, resolveSkillImportUrl } from './skill-url-import';

export type FetchLike = typeof fetch;

export const SKILL_HUB_CATEGORIES = [
  'Coding',
  'DevOps & Cloud',
  'Research & Writing',
  'Data & Analysis',
  'Security & QA',
  'Productivity',
] as const;

export type SkillHubCategory = (typeof SKILL_HUB_CATEGORIES)[number];
export type SkillHubSource = 'curated' | 'github';

export interface SkillHubEntry {
  id: string;
  name: string;
  title: string;
  description: string;
  category: SkillHubCategory;
  source: SkillHubSource;
  author: string;
  tags: readonly string[];
  /** Remote SKILL.md URL when `source === 'github'`; null for built-in curated hub templates. */
  url: string | null;
  /** Ready-to-install SKILL.md body for curated entries (null for live remote entries until previewed). */
  body: string | null;
  stars?: number;
}

export interface SkillHubSearchResult {
  items: SkillHubEntry[];
  categories: readonly SkillHubCategory[];
  liveStatus: 'skipped' | 'ok' | 'unavailable';
}

export interface SkillUrlPreviewResult {
  name: string;
  description: string;
  body: string;
  sourceUrl: string;
  resolvedUrl: string;
  ignoredKeys: string[];
  secretsRedacted: boolean;
  scan: ScanSummaryDto;
}

export const CURATED_SKILL_HUB_CATALOG: readonly SkillHubEntry[] = Object.freeze([
  {
    id: 'curated:pr-review-checklist',
    name: 'pr-review-checklist',
    title: 'Pull Request Review Checklist',
    description: 'Review pull requests for correctness, edge cases, regressions, test coverage, and security boundaries before approving.',
    category: 'Coding',
    source: 'curated',
    author: 'Digby Community',
    tags: ['git', 'code-review', 'pr', 'quality'],
    url: null,
    body: [
      '# Pull Request Review Checklist',
      '',
      'When reviewing a pull request or diff:',
      '',
      '1. **Scope & intent**: Verify every changed file matches the stated goal and flag unrelated churn.',
      '2. **Correctness & edge cases**: Check null/undefined inputs, empty collections, error paths, concurrency races, and boundary values.',
      '3. **Security & tenancy**: Confirm authentication, authorization, input validation, and output encoding on every new or edited boundary.',
      '4. **Tests**: Confirm deterministic regression tests cover both the happy path and the failure mode being fixed.',
      '5. **Output format**: Group findings by severity (`Blocker`, `Major`, `Minor`, `Note`) with exact file and line references.',
    ].join('\n'),
  },
  {
    id: 'curated:tdd-bugfix-loop',
    name: 'tdd-bugfix-loop',
    title: 'Fail-First Bugfix Loop',
    description: 'Fix software bugs by reproducing with a failing regression test first, applying the minimal root-cause fix, and re-running related suites.',
    category: 'Coding',
    source: 'curated',
    author: 'Digby Community',
    tags: ['testing', 'debugging', 'tdd', 'regression'],
    url: null,
    body: [
      '# Fail-First Bugfix Loop',
      '',
      '1. Locate the root cause by reading the failing code path and surrounding tests.',
      '2. Write a minimal, deterministic unit or integration test that reproduces the defect and verify it FAILS before editing production code.',
      '3. Apply the smallest structural fix at the root cause (avoid band-aid conditionals or hardcoded special cases).',
      '4. Re-run the new test plus all sibling suites and typechecks until everything is green.',
      '5. Summarize the root cause, the fix, and the exact verification commands run.',
    ].join('\n'),
  },
  {
    id: 'curated:api-contract-audit',
    name: 'api-contract-audit',
    title: 'REST & OpenAPI Contract Audit',
    description: 'Audit HTTP endpoints for schema validation, consistent error codes, idempotency, pagination bounds, and OpenAPI spec parity.',
    category: 'Coding',
    source: 'curated',
    author: 'Digby Community',
    tags: ['api', 'openapi', 'rest', 'validation'],
    url: null,
    body: [
      '# REST & OpenAPI Contract Audit',
      '',
      'For every new or modified HTTP route:',
      '',
      '1. Validate params, query, and body with explicit length/range bounds.',
      '2. Return deterministic status codes (`400` validation, `401` unauthenticated, `403` forbidden, `404` missing/foreign resource, `409` conflict, `422` semantic refusal).',
      '3. Bound list endpoints with safe default and maximum page sizes.',
      '4. Ensure non-mutating reads are idempotent and mutations return clear response envelopes.',
      '5. Keep the OpenAPI specification synchronized with route definitions.',
    ].join('\n'),
  },
  {
    id: 'curated:sql-migration-safety',
    name: 'sql-migration-safety',
    title: 'Zero-Downtime SQL Migration Check',
    description: 'Review Postgres schema migrations for lock hazards, backwards compatibility during rolling deploys, backfill safety, and rollback plans.',
    category: 'DevOps & Cloud',
    source: 'curated',
    author: 'Digby Community',
    tags: ['postgres', 'sql', 'migrations', 'prisma'],
    url: null,
    body: [
      '# Zero-Downtime SQL Migration Check',
      '',
      'Before applying or shipping a database migration:',
      '',
      '1. **Expand-and-contract**: Add nullable columns or new tables first; drop old columns only in a later release after readers stop referencing them.',
      '2. **Lock safety**: Build large indexes concurrently (non-blocking) and avoid adding non-nullable columns without a fast default or expand-and-contract step.',
      '3. **Backfills**: Batch large data backfills outside the DDL transaction with throttled chunks.',
      '4. **Null semantics**: Audit every query touching nullable boolean or timestamp columns for explicit `IS NULL` handling.',
    ].join('\n'),
  },
  {
    id: 'curated:docker-compose-hardening',
    name: 'docker-compose-hardening',
    title: 'Docker Compose Self-Host Hardening',
    description: 'Harden Docker Compose stacks with loopback bindings, non-root users, healthchecks, restart policies, resource bounds, and secret hygiene.',
    category: 'DevOps & Cloud',
    source: 'curated',
    author: 'Digby Community',
    tags: ['docker', 'selfhost', 'compose', 'containers'],
    url: null,
    body: [
      '# Docker Compose Self-Host Hardening',
      '',
      '1. Bind internal services to `127.0.0.1` or private compose networks; expose only the TLS reverse proxy publicly.',
      '2. Pin major/minor image tags (or digests for air-gapped bundles) and verify container healthchecks.',
      '3. Run application containers as a non-root user with dropped Linux capabilities where feasible.',
      '4. Never embed default secrets in Compose files; fail closed when required keys are missing.',
      '5. Add bounded log rotation and build-cache pruning to prevent host disk exhaustion.',
    ].join('\n'),
  },
  {
    id: 'curated:incident-postmortem',
    name: 'incident-postmortem',
    title: 'Blameless Incident Postmortem',
    description: 'Write a structured blameless incident postmortem with UTC timeline, customer impact, root cause, detection gaps, and concrete follow-ups.',
    category: 'DevOps & Cloud',
    source: 'curated',
    author: 'Digby Community',
    tags: ['sre', 'incident', 'postmortem', 'ops'],
    url: null,
    body: [
      '# Blameless Incident Postmortem',
      '',
      'Produce a concise postmortem with these exact sections:',
      '',
      '1. **Summary & Impact**: What broke, who was affected, start/end timestamps (UTC), and severity.',
      '2. **Timeline**: Chronological UTC bullets covering trigger, detection, mitigation, and full recovery.',
      '3. **Root Cause**: The technical and systemic factors that allowed the failure.',
      '4. **What Went Well / Gaps**: Monitoring, runbooks, and rollback behavior.',
      '5. **Action Items**: Concrete, testable preventative fixes with owner and priority.',
    ].join('\n'),
  },
  {
    id: 'curated:release-notes-writer',
    name: 'release-notes-writer',
    title: 'User-Facing Release Notes',
    description: 'Turn merged commits and pull requests into crisp user-facing release notes grouped by New, Improved, and Fixed without internal jargon.',
    category: 'Research & Writing',
    source: 'curated',
    author: 'Digby Community',
    tags: ['changelog', 'writing', 'releases', 'product'],
    url: null,
    body: [
      '# User-Facing Release Notes',
      '',
      '1. Group changes under **New**, **Improved**, and **Fixed**.',
      '2. Lead each bullet with the user benefit rather than internal file names, ticket hashes, or refactor details.',
      '3. Combine related commits into a single clear bullet and omit purely internal test or CI churn.',
      '4. Highlight breaking changes or required operator steps in a callout at the top.',
    ].join('\n'),
  },
  {
    id: 'curated:technical-rfc-writer',
    name: 'technical-rfc-writer',
    title: 'Architecture RFC & Trade-off Brief',
    description: 'Draft a crisp engineering RFC covering problem statement, constraints, options compared in a trade-off table, chosen design, and rollout risks.',
    category: 'Research & Writing',
    source: 'curated',
    author: 'Digby Community',
    tags: ['architecture', 'rfc', 'design', 'engineering'],
    url: null,
    body: [
      '# Architecture RFC & Trade-off Brief',
      '',
      'Structure the document into:',
      '',
      '1. **Context & Goals**: Problem being solved, explicit non-goals, and hard constraints.',
      '2. **Options Considered**: Compare 2–3 realistic alternatives in a Markdown table (complexity, latency/cost, security, reversibility).',
      '3. **Recommended Design**: Data flow, interfaces, failure modes, and invariants.',
      '4. **Rollout & Verification**: Migration steps, kill switches/rollback path, and measurable acceptance criteria.',
    ].join('\n'),
  },
  {
    id: 'curated:dataset-sanity-audit',
    name: 'dataset-sanity-audit',
    title: 'Dataset & CSV Sanity Audit',
    description: 'Audit tabular datasets for missing values, duplicate keys, schema drift, outliers, timezone mismatches, and silent truncation before analysis.',
    category: 'Data & Analysis',
    source: 'curated',
    author: 'Digby Community',
    tags: ['data', 'csv', 'analytics', 'quality'],
    url: null,
    body: [
      '# Dataset & CSV Sanity Audit',
      '',
      'Before running downstream metrics or models on a dataset:',
      '',
      '1. Report row count, column types, null percentages, and distinct-key uniqueness.',
      '2. Check for duplicate primary keys, mixed date/timezone formats, and currency/unit inconsistencies.',
      '3. Inspect min/median/p95/max distributions to spot sentinel values (e.g., `-1`, `999999`, `1970-01-01`).',
      '4. Summarize blocking data-quality issues separately from safe-to-proceed observations.',
    ].join('\n'),
  },
  {
    id: 'curated:security-threat-model',
    name: 'security-threat-model',
    title: 'STRIDE Security Threat Model',
    description: 'Perform a focused STRIDE threat model over trust boundaries, credentials, untrusted inputs, SSRF/injection paths, and fail-closed controls.',
    category: 'Security & QA',
    source: 'curated',
    author: 'Digby Community',
    tags: ['security', 'stride', 'threat-model', 'ssrf'],
    url: null,
    body: [
      '# STRIDE Security Threat Model',
      '',
      '1. **Assets & Trust Boundaries**: List sensitive data, credentials, and every network/process boundary.',
      '2. **Threat Enumeration**: Walk Spoofing, Tampering, Repudiation, Information Disclosure, Denial of Service, and Elevation of Privilege.',
      '3. **Untrusted Inputs**: Trace every external string/URL/file for injection, SSRF, path traversal, or prompt smuggling.',
      '4. **Mitigations**: Require fail-closed defaults, least-privilege scoping, and automated regression tests for each high-risk path.',
    ].join('\n'),
  },
  {
    id: 'curated:weekly-exec-digest',
    name: 'weekly-exec-digest',
    title: 'Weekly Executive Status Digest',
    description: 'Distill scattered project updates, tickets, and threads into a 1-page weekly status digest: Wins, Risks/Blockers, Decisions Needed, and Next Week.',
    category: 'Productivity',
    source: 'curated',
    author: 'Digby Community',
    tags: ['status', 'summary', 'executive', 'weekly'],
    url: null,
    body: [
      '# Weekly Executive Status Digest',
      '',
      'Keep the update scannable and under one page:',
      '',
      '1. **Shipped / Wins**: Concrete outcomes delivered (3–5 bullets max).',
      '2. **Risks & Blockers**: Specific issue, impact, and mitigation owner.',
      '3. **Decisions Needed**: Clear binary or multiple-choice asks with a recommended default.',
      '4. **Next Week Focus**: Top 3 milestones with target dates.',
    ].join('\n'),
  },
  {
    id: 'curated:meeting-action-extractor',
    name: 'meeting-action-extractor',
    title: 'Meeting Decisions & Action Items',
    description: 'Extract crisp decisions, owner-assigned action items with due dates, and open questions from raw meeting notes or transcripts.',
    category: 'Productivity',
    source: 'curated',
    author: 'Digby Community',
    tags: ['meetings', 'notes', 'actions', 'summary'],
    url: null,
    body: [
      '# Meeting Decisions & Action Items',
      '',
      'From the provided transcript or notes, output only verified facts:',
      '',
      '1. **Decisions Made**: Bullet each confirmed decision without editorializing.',
      '2. **Action Items**: Markdown table with `Owner | Action | Due Date` (mark `TBD` when unstated — never invent dates).',
      '3. **Open Questions**: Unresolved items requiring follow-up.',
    ].join('\n'),
  },
]);

interface CacheEntry {
  at: number;
  items: SkillHubEntry[];
  ok: boolean;
}

const LIVE_CACHE_TTL_MS = 5 * 60 * 1000;
const LIVE_NEGATIVE_CACHE_TTL_MS = 60 * 1000;
const LIVE_CACHE_MAX_ENTRIES = 64;
const liveSearchCache = new Map<string, CacheEntry>();

export function clearSkillHubCacheForTests(): void {
  liveSearchCache.clear();
}

function tokenizeQuery(q: string): string[] {
  return q
    .toLowerCase()
    .replace(/[^a-z0-9-]+/g, ' ')
    .split(/\s+/)
    .filter((t) => t.length >= 2);
}

function scoreCuratedEntry(entry: SkillHubEntry, terms: string[]): number {
  if (terms.length === 0) return 1;
  const hay = `${entry.name} ${entry.title} ${entry.description} ${entry.category} ${entry.tags.join(' ')}`.toLowerCase();
  let score = 0;
  for (const term of terms) {
    if (entry.name.includes(term)) score += 4;
    else if (entry.title.toLowerCase().includes(term)) score += 3;
    else if (entry.tags.some((tg) => tg.includes(term))) score += 2.5;
    else if (hay.includes(term)) score += 1;
  }
  return score;
}

function sanitizeSkillSlug(raw: string): string {
  const cleaned = raw
    .toLowerCase()
    .replace(/[^a-z0-9-]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 64);
  return cleaned && /^[a-z0-9]/.test(cleaned) ? cleaned : 'community-skill';
}

function inferCategory(text: string): SkillHubCategory {
  const lower = text.toLowerCase();
  if (/\b(security|audit|threat|vuln|pentest|owasp)\b/.test(lower)) return 'Security & QA';
  if (/\b(docker|k8s|kubernetes|terraform|devops|deploy|ci|cd|cloud|aws|infra)\b/.test(lower)) return 'DevOps & Cloud';
  if (/\b(sql|csv|data|analytics|pandas|chart|metrics)\b/.test(lower)) return 'Data & Analysis';
  if (/\b(write|docs|blog|rfc|changelog|research|report)\b/.test(lower)) return 'Research & Writing';
  if (/\b(meeting|email|calendar|digest|todo|notes|productivity)\b/.test(lower)) return 'Productivity';
  return 'Coding';
}

export interface SearchSkillHubOptions {
  query?: string;
  category?: string;
  liveGitHub?: boolean;
  limit?: number;
  fetchFn?: FetchLike;
  now?: () => number;
}

async function fetchLiveGitHubSkills(
  query: string,
  fetchFn: FetchLike,
  nowMs: number,
): Promise<{ items: SkillHubEntry[]; ok: boolean }> {
  const cacheKey = query.trim().toLowerCase();
  const cached = liveSearchCache.get(cacheKey);
  if (cached) {
    const ttl = cached.ok ? LIVE_CACHE_TTL_MS : LIVE_NEGATIVE_CACHE_TTL_MS;
    if (nowMs - cached.at < ttl) {
      return { items: cached.items, ok: cached.ok };
    }
  }
  const cacheResult = (items: SkillHubEntry[], ok: boolean) => {
    if (liveSearchCache.size >= LIVE_CACHE_MAX_ENTRIES) {
      const oldestKey = liveSearchCache.keys().next().value;
      if (oldestKey !== undefined) liveSearchCache.delete(oldestKey);
    }
    liveSearchCache.set(cacheKey, { at: nowMs, items, ok });
    return { items, ok };
  };

  const ghQuery = `${query.trim()} SKILL.md in:name,description,readme`;
  const searchUrl = `https://api.github.com/search/repositories?q=${encodeURIComponent(ghQuery)}&sort=stars&order=desc&per_page=8`;

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 5_000);
  try {
    const res = await fetchFn(searchUrl, {
      method: 'GET',
      redirect: 'manual',
      signal: controller.signal,
      headers: {
        Accept: 'application/vnd.github+json',
        'User-Agent': 'digby-skills-hub/1.0',
      },
    });
    if (!res.ok) return cacheResult([], false);
    const json = (await res.json()) as {
      items?: Array<{
        id?: number;
        full_name?: string;
        name?: string;
        description?: string | null;
        default_branch?: string;
        stargazers_count?: number;
        topics?: string[];
        owner?: { login?: string };
      }>;
    };
    const rawItems = Array.isArray(json?.items) ? json.items : [];
    const out: SkillHubEntry[] = [];
    for (const repo of rawItems) {
      const fullName = String(repo.full_name || '').trim();
      if (!/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/.test(fullName)) continue;
      const branch = String(repo.default_branch || 'main').replace(/[^A-Za-z0-9._/-]/g, '') || 'main';
      const candidateUrl = `https://github.com/${fullName}/blob/${branch}/SKILL.md`;
      // Double-check against our canonical SSRF/allowlist resolver.
      try {
        resolveSkillImportUrl(candidateUrl);
      } catch {
        continue;
      }
      const desc = String(repo.description || `Community SKILL.md from ${fullName}`).replace(/[\r\n]+/g, ' ').trim().slice(0, 280);
      const tags = Array.isArray(repo.topics)
        ? repo.topics.filter((t): t is string => typeof t === 'string').slice(0, 5)
        : [];
      out.push({
        id: `github:${fullName}`,
        name: sanitizeSkillSlug(repo.name || fullName.split('/')[1] || 'skill'),
        title: fullName,
        description: desc,
        category: inferCategory(`${fullName} ${desc} ${tags.join(' ')}`),
        source: 'github',
        author: String(repo.owner?.login || fullName.split('/')[0] || 'github'),
        tags,
        url: candidateUrl,
        body: null,
        stars: typeof repo.stargazers_count === 'number' ? repo.stargazers_count : undefined,
      });
    }

    return cacheResult(out, true);
  } catch {
    return cacheResult([], false);
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Search the public Skills Hub (curated offline catalog + optional live GitHub
 * SKILL.md discovery). Never throws on upstream GitHub failure — degrades
 * cleanly to curated results with `liveStatus: 'unavailable'`.
 */
export async function searchSkillHub(opts: SearchSkillHubOptions = {}): Promise<SkillHubSearchResult> {
  const query = String(opts.query ?? '').trim();
  const category = String(opts.category ?? '').trim();
  const limit = Math.max(1, Math.min(50, Math.floor(opts.limit ?? 24)));
  const terms = tokenizeQuery(query);
  const nowMs = (opts.now ?? Date.now)();

  let curated = CURATED_SKILL_HUB_CATALOG.filter((entry) =>
    !category || category === 'all' || entry.category === category,
  );
  if (terms.length > 0) {
    curated = curated
      .map((entry) => ({ entry, score: scoreCuratedEntry(entry, terms) }))
      .filter((x) => x.score > 0)
      .sort((a, b) => b.score - a.score || a.entry.name.localeCompare(b.entry.name))
      .map((x) => x.entry);
  }

  let liveItems: SkillHubEntry[] = [];
  let liveStatus: 'skipped' | 'ok' | 'unavailable' = 'skipped';
  if (opts.liveGitHub && query.length >= 2) {
    const fetchFn = opts.fetchFn ?? (globalThis.fetch as unknown as FetchLike);
    if (typeof fetchFn === 'function') {
      const live = await fetchLiveGitHubSkills(query, fetchFn, nowMs);
      liveStatus = live.ok ? 'ok' : 'unavailable';
      liveItems = live.items.filter((entry) =>
        !category || category === 'all' || entry.category === category,
      );
    } else {
      liveStatus = 'unavailable';
    }
  }

  const seenNames = new Set(curated.map((c) => c.id));
  const combined = [...curated];
  for (const item of liveItems) {
    if (!seenNames.has(item.id)) {
      seenNames.add(item.id);
      combined.push(item);
    }
  }

  return {
    items: combined.slice(0, limit),
    categories: SKILL_HUB_CATEGORIES,
    liveStatus,
  };
}

/**
 * Fetch, parse, redact secrets, and run `scanSkill` on a remote SKILL.md URL
 * WITHOUT saving it to the user's library — powers the pre-install security
 * preview in `Account → Skills → Discover`.
 */
export async function previewSkillFromUrl(
  rawUrl: string,
  opts: { fetchFn?: FetchLike } = {},
): Promise<SkillUrlPreviewResult> {
  const fetched = await fetchAndVerifySkillFromUrl(rawUrl, { fetch: opts.fetchFn });
  const { parsed, scan } = fetched;
  const redactedDesc = redactInboundSecrets(parsed.description);
  const redactedBody = redactInboundSecrets(parsed.body);
  const secretsRedacted = redactedDesc !== parsed.description || redactedBody !== parsed.body;

  return {
    name: parsed.name,
    description: redactedDesc,
    body: redactedBody,
    sourceUrl: fetched.sourceUrl,
    resolvedUrl: fetched.resolvedUrl,
    ignoredKeys: parsed.ignoredKeys,
    secretsRedacted,
    scan: scanResultDto(scan),
  };
}

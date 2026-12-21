/**
 * AGT-8 — work sync: the limits, kinds and supported file types (docs/WORK_SYNC.md).
 *
 * PURE LEAF — no imports beyond the AGT-7 air-gap leaf, so the routes, the
 * engine, the tool and the tests all read ONE table. No env knobs: every bound
 * here is a value, not a policy switch (no new env vars — the brief's rule),
 * and the per-source caps an admin can move live on the source row.
 */

import { airgapMode } from '../connectors/airgap';

export const WORK_SYNC_PROVIDERS = ['microsoft', 'google', 'jira', 'confluence', 'notion', 'linear'] as const;
export type WorkSyncProvider = (typeof WORK_SYNC_PROVIDERS)[number];

export const ENTERPRISE_TOKEN_PROVIDERS = ['jira', 'confluence', 'notion', 'linear'] as const;
export type EnterpriseTokenProvider = (typeof ENTERPRISE_TOKEN_PROVIDERS)[number];

export function isEnterpriseTokenProvider(x: unknown): x is EnterpriseTokenProvider {
  return typeof x === 'string' && (ENTERPRISE_TOKEN_PROVIDERS as readonly string[]).includes(x);
}

export function providerDisplayName(provider: string, webUrl?: string | null): string {
  switch (provider) {
    case 'google': return 'Google Drive';
    case 'microsoft': return /sharepoint\.com/i.test(webUrl ?? '') ? 'SharePoint' : 'OneDrive';
    case 'jira': return 'Jira';
    case 'confluence': return 'Confluence';
    case 'notion': return 'Notion';
    case 'linear': return 'Linear';
    default: return provider || 'Work files';
  }
}

export const WORK_SYNC_KINDS = ['personal', 'org'] as const;
export type WorkSyncKind = (typeof WORK_SYNC_KINDS)[number];

/**
 * Org-source permission-check modes (Admin → Work sources):
 *   standard       — direct user grants, group grants, domain / tenant grants, and
 *                    anyone-with-link / organisation links treated as visible to the
 *                    source's OWN tenant or domain only;
 *   exclude_links  — as standard, but sharing links grant nothing;
 *   direct_only    — only grants naming a person (user id / email); groups, domains
 *                    and links grant nothing.
 */
export const PERMISSION_MODES = ['standard', 'exclude_links', 'direct_only'] as const;
export type PermissionMode = (typeof PERMISSION_MODES)[number];

export function isProvider(x: unknown): x is WorkSyncProvider {
  return typeof x === 'string' && (WORK_SYNC_PROVIDERS as readonly string[]).includes(x);
}
export function isPermissionMode(x: unknown): x is PermissionMode {
  return typeof x === 'string' && (PERMISSION_MODES as readonly string[]).includes(x);
}

export const WORK_SYNC_LIMITS = Object.freeze({
  /** Per-file size cap: the default and the most an admin may set (KB uploads cap at 30 MB). */
  maxFileBytesDefault: 25 * 1024 * 1024,
  maxFileBytesMax: 50 * 1024 * 1024,
  /** Files per source: the default for a personal source, an org source, and the hard ceiling. */
  maxItemsPersonal: 2000,
  maxItemsOrgDefault: 10_000,
  maxItemsMax: 50_000,
  /** Extracted text kept per file (characters) and chunks per file. */
  textCharsMax: 200_000,
  chunksPerItemMax: 200,
  /** One run of one source: provider pages read, files processed (content and / or ACL), wall-clock budget. */
  pagesPerRun: 5,
  itemsPerRun: 40,
  runBudgetMs: 45_000,
  /** Provider page sizes (Graph delta $top; Drive pageSize — max 1000, we stay small). */
  pageSize: 100,
  /** Sources per cron pass, and the pass's wall-clock budget (the cron fires every 300 s). */
  sourcesPerPass: 6,
  passBudgetMs: 240_000,
  /** Successful incremental sync cadence per source. */
  syncIntervalMs: 5 * 60_000,
  /** The periodic ACL re-check sweep: per org source cadence and items re-checked per run. */
  aclSweepIntervalMs: 6 * 60 * 60_000,
  aclSweepBatch: 200,
  /** An org source that has not synced successfully for this long stops serving (its revocations are not propagating). */
  orgFreshnessMs: 24 * 60 * 60_000,
  /** A user's resolved principals are cached this long (short TTL: group changes land within it). */
  principalTtlMs: 10 * 60_000,
  /** Failure backoff: base, ceiling (exponential on consecutive failures). */
  backoffBaseMs: 60_000,
  backoffMaxMs: 60 * 60_000,
  /** Include / exclude rules per source, each at most this long. */
  pathRulesMax: 50,
  pathRuleMax: 400,
  /** Transitive group memberships kept per identity (Graph pages of 999 / Directory pages of 200). */
  groupsMax: 2000,
  /** search_work_files: results returned and the snippet length per result. */
  searchTopKDefault: 6,
  searchTopKMax: 12,
  snippetChars: 1200,
  queryMax: 500,
});

/** Org sources and personal sources may not be created in air-gap mode, the cron does nothing, the tool is not offered. */
export function workSyncAvailable(env: Record<string, string | undefined> = process.env): boolean {
  return !airgapMode(env);
}

// ── Supported file types ─────────────────────────────────────────────────────

export const GOOGLE_DOC = 'application/vnd.google-apps.document';
export const GOOGLE_SHEET = 'application/vnd.google-apps.spreadsheet';
export const GOOGLE_SLIDES = 'application/vnd.google-apps.presentation';
export const GOOGLE_FOLDER = 'application/vnd.google-apps.folder';

const DOCX = 'application/vnd.openxmlformats-officedocument.wordprocessingml.document';
const XLSX = 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet';
const PPTX = 'application/vnd.openxmlformats-officedocument.presentationml.presentation';

/** The extraction family a file falls in, or null (not indexed: skipped with reason 'type'). */
export type ExtractFamily = 'pdf' | 'docx' | 'xlsx' | 'pptx' | 'text' | 'gdoc' | 'gsheet' | 'gslides';

const BY_MIME: Readonly<Record<string, ExtractFamily>> = Object.freeze({
  'application/pdf': 'pdf',
  [DOCX]: 'docx',
  [XLSX]: 'xlsx',
  [PPTX]: 'pptx',
  'text/plain': 'text',
  'text/markdown': 'text',
  'text/csv': 'text',
  [GOOGLE_DOC]: 'gdoc',
  [GOOGLE_SHEET]: 'gsheet',
  [GOOGLE_SLIDES]: 'gslides',
});

const BY_EXT: Readonly<Record<string, ExtractFamily>> = Object.freeze({
  pdf: 'pdf', docx: 'docx', xlsx: 'xlsx', pptx: 'pptx', txt: 'text', md: 'text', markdown: 'text', csv: 'text',
});

export function extractFamily(mimeType: string | null | undefined, name: string | null | undefined): ExtractFamily | null {
  const m = String(mimeType ?? '').toLowerCase().split(';')[0].trim();
  if (BY_MIME[m]) return BY_MIME[m];
  const ext = String(name ?? '').toLowerCase().match(/\.([a-z0-9]{1,10})$/)?.[1];
  return ext && BY_EXT[ext] ? BY_EXT[ext] : null;
}

/** Google-native files are exported, so their size is not known up front (Drive reports none). */
export function isGoogleNative(mimeType: string | null | undefined): boolean {
  return String(mimeType ?? '').startsWith('application/vnd.google-apps.');
}

// ── Include / exclude paths ──────────────────────────────────────────────────

/** "/Finance/", "Finance", " /finance " → "/finance" (case-insensitive, no trailing slash; "" = root). */
export function normalizeRulePath(p: string): string {
  const s = String(p ?? '').trim().replace(/\\/g, '/').replace(/\/+/g, '/').replace(/\/$/, '');
  if (!s) return '';
  return (s.startsWith('/') ? s : `/${s}`).toLowerCase();
}

/** Clean an admin's rule list: trimmed, normalized, deduped, bounded. Empty rules (the root) are dropped. */
export function cleanPathRules(rules: unknown): string[] {
  if (!Array.isArray(rules)) return [];
  const out: string[] = [];
  for (const r of rules) {
    if (typeof r !== 'string') continue;
    const n = normalizeRulePath(r.slice(0, WORK_SYNC_LIMITS.pathRuleMax));
    if (n && !out.includes(n)) out.push(n);
    if (out.length >= WORK_SYNC_LIMITS.pathRulesMax) break;
  }
  return out;
}

const underPrefix = (path: string, prefix: string) => path === prefix || path.startsWith(`${prefix}/`);

/**
 * Does a file at `path` (its folder path inside the drive + its name, e.g.
 * "/Finance/Q3/plan.docx") pass the source's rules? Excludes win; with any
 * include rule, the file must be under one. An UNKNOWN path (null) passes only
 * when there are no rules at all — never guessed (fail closed).
 */
export function pathAllowed(path: string | null, includes: readonly string[], excludes: readonly string[]): boolean {
  if (!includes.length && !excludes.length) return true;
  if (path === null) return false;
  const p = normalizeRulePath(path);
  if (excludes.some((e) => underPrefix(p, e))) return false;
  if (includes.length && !includes.some((i) => underPrefix(p, i))) return false;
  return true;
}

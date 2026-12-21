/**
 * BM25F schema-aware tool search index for deferred / lazy tool discovery
 * (SOTA Phase 1B).
 *
 * Indexes every offered tool's:
 *   - name tokens (snake_case & camelCase split)        — weight 4.0
 *   - MCP server slug (`mcp_<slug>_*`) / group tokens   — weight 3.0
 *   - description text                                  — weight 2.0
 *   - parameter property names & parameter descriptions — weight 1.2
 *
 * Pure zero-dependency leaf: synchronous, deterministic, O(N) over typical
 * catalogs (50–500 tools, < 1 ms per query). Enables `load_tools({ query })`
 * to find the right tool from a 150-tool MCP + connector catalog even when the
 * user's query uses natural-language verbs or parameter names not present in
 * the tool's bare function name.
 */

export interface ToolSchemaLike {
  function?: {
    name?: string;
    description?: string;
    parameters?: {
      properties?: Record<string, unknown>;
      [k: string]: unknown;
    };
  };
}

export interface ToolSearchHit {
  name: string;
  score: number;
  serverSlug?: string;
  matchedFields: Array<'name' | 'server' | 'description' | 'params'>;
}

export interface ToolSearchOptions {
  /** Max results to return (default 12). */
  limit?: number;
  /** Optional tool names to skip (e.g. already visible tools). */
  exclude?: ReadonlySet<string>;
  /** Optional MCP server slug filter (`mcp_<slug>_*`). */
  serverSlug?: string;
  /** Optional allowlist of candidate tool names. */
  restrictTo?: ReadonlySet<string>;
}

const STOP_WORDS = new Set([
  'the', 'and', 'for', 'with', 'from', 'that', 'this', 'into', 'onto', 'your',
  'tool', 'tools', 'call', 'using', 'use', 'used', 'when', 'only', 'also',
  'returns', 'return', 'given', 'optional', 'string', 'object', 'array',
  'boolean', 'number', 'true', 'false', 'null', 'default', 'value', 'values',
]);

const WEIGHTS = {
  name: 4.0,
  server: 3.0,
  description: 2.0,
  params: 1.2,
} as const;

const K1 = 1.2;
const B = 0.75;

const MCP_SLUG_RE = /^mcp_([a-z0-9]{1,12})_/;

/** Extract the `<slug>` from a user-MCP exposed name `mcp_<slug>_<tool>`, or undefined. */
export function extractMcpServerSlug(toolName: string): string | undefined {
  const m = MCP_SLUG_RE.exec(String(toolName ?? ''));
  return m ? m[1] : undefined;
}

/** Light, deterministic normalization for singular/plural & common verb endings. */
function normalizeToken(tok: string): string {
  if (tok.length <= 4) return tok;
  if (tok.endsWith('ies') && tok.length > 5) return tok.slice(0, -3) + 'y';
  if (tok.endsWith('ing') && tok.length > 6) return tok.slice(0, -3);
  if (tok.endsWith('es') && /(?:ch|sh|ss|x|z)es$/.test(tok) && tok.length > 5) return tok.slice(0, -2);
  if (tok.endsWith('s') && !tok.endsWith('ss') && tok.length > 4) return tok.slice(0, -1);
  return tok;
}

/** Tokenize identifiers (snake_case, camelCase, kebab-case) and prose into normalized terms. */
export function tokenizeToolText(text: string | undefined | null, opts?: { keepShort?: boolean }): string[] {
  const raw = String(text ?? '');
  if (!raw) return [];
  // Split camelCase boundaries before lowercasing so `createIssue` → `create issue`.
  const splitCamel = raw.replace(/([a-z0-9])([A-Z])/g, '$1 $2').toLowerCase();
  const minLen = opts?.keepShort ? 2 : 3;
  const parts = splitCamel.split(/[^a-z0-9]+/);
  const out: string[] = [];
  for (const p of parts) {
    if (p.length < minLen || STOP_WORDS.has(p)) continue;
    out.push(p);
    const norm = normalizeToken(p);
    if (norm !== p && norm.length >= minLen) out.push(norm);
  }
  return out;
}

interface IndexedDoc {
  name: string;
  serverSlug?: string;
  /** Weighted term frequency per normalized token across all fields. */
  tf: Map<string, number>;
  /** Which fields contain each token (for explainability / tie-breaking). */
  fields: Map<string, Set<'name' | 'server' | 'description' | 'params'>>;
  /** Total weighted document length. */
  length: number;
}

function collectParamTokens(params: any, maxDepth = 3): string[] {
  if (!params || typeof params !== 'object' || maxDepth <= 0) return [];
  const out: string[] = [];
  const props = params.properties;
  if (props && typeof props === 'object') {
    for (const [key, val] of Object.entries(props)) {
      out.push(...tokenizeToolText(key, { keepShort: true }));
      if (val && typeof val === 'object') {
        const v = val as any;
        if (typeof v.description === 'string') out.push(...tokenizeToolText(v.description));
        if (Array.isArray(v.enum)) {
          for (const e of v.enum.slice(0, 12)) {
            if (typeof e === 'string') out.push(...tokenizeToolText(e));
          }
        }
        if (v.properties) out.push(...collectParamTokens(v, maxDepth - 1));
      }
    }
  }
  return out;
}

export class ToolSearchIndex {
  private docs = new Map<string, IndexedDoc>();
  private df = new Map<string, number>();
  private avgLen = 1;

  constructor(schemas?: readonly ToolSchemaLike[]) {
    if (schemas?.length) this.indexSchemas(schemas);
  }

  get size(): number {
    return this.docs.size;
  }

  /** Rebuild the index from a tool schema list. */
  indexSchemas(schemas: readonly ToolSchemaLike[]): void {
    this.docs.clear();
    this.df.clear();
    let totalLen = 0;

    for (const sc of schemas) {
      const name = String(sc?.function?.name ?? '').trim();
      if (!name || this.docs.has(name)) continue;

      const serverSlug = extractMcpServerSlug(name);
      const tf = new Map<string, number>();
      const fields = new Map<string, Set<'name' | 'server' | 'description' | 'params'>>();
      let docLen = 0;

      const add = (tokens: string[], field: 'name' | 'server' | 'description' | 'params') => {
        const w = WEIGHTS[field];
        for (const tok of tokens) {
          tf.set(tok, (tf.get(tok) ?? 0) + w);
          let fset = fields.get(tok);
          if (!fset) {
            fset = new Set();
            fields.set(tok, fset);
          }
          fset.add(field);
          docLen += w;
        }
      };

      // Name tokens (keep 2-char tokens like `pr`, `db`, `id`, `io`, `ui` from tool names)
      add(tokenizeToolText(name, { keepShort: true }), 'name');
      // Full literal name token for exact match boost
      const lowerName = name.toLowerCase();
      tf.set(lowerName, (tf.get(lowerName) ?? 0) + WEIGHTS.name * 1.5);
      fields.set(lowerName, new Set(['name']));
      docLen += WEIGHTS.name * 1.5;

      if (serverSlug) {
        add(tokenizeToolText(serverSlug, { keepShort: true }), 'server');
      }

      if (typeof sc?.function?.description === 'string') {
        add(tokenizeToolText(sc.function.description), 'description');
      }

      if (sc?.function?.parameters) {
        add(collectParamTokens(sc.function.parameters), 'params');
      }

      this.docs.set(name, { name, serverSlug, tf, fields, length: Math.max(1, docLen) });
      totalLen += Math.max(1, docLen);

      for (const tok of tf.keys()) {
        this.df.set(tok, (this.df.get(tok) ?? 0) + 1);
      }
    }

    this.avgLen = this.docs.size > 0 ? totalLen / this.docs.size : 1;
  }

  /** Rank matching tools for a natural-language or identifier query using BM25F. */
  search(query: string, opts: ToolSearchOptions = {}): ToolSearchHit[] {
    const raw = String(query ?? '').trim();
    if (!raw || this.docs.size === 0) return [];

    // Extract query tokens (allow 2-char tokens like "db", "pr", "ui" ONLY if present in index df).
    const rawParts = raw.replace(/([a-z0-9])([A-Z])/g, '$1 $2').toLowerCase().split(/[^a-z0-9_]+/);
    const queryTerms = new Set<string>();
    for (const part of rawParts) {
      if (!part) continue;
      if (part.includes('_') && this.df.has(part)) queryTerms.add(part);
      for (const tok of tokenizeToolText(part, { keepShort: true })) {
        if (tok.length >= 3 || this.df.has(tok)) queryTerms.add(tok);
      }
    }
    if (queryTerms.size === 0) return [];

    const N = this.docs.size;
    const limit = Math.max(1, Math.min(opts.limit ?? 12, 50));
    const serverFilter = opts.serverSlug ? opts.serverSlug.toLowerCase().trim() : undefined;
    const hits: ToolSearchHit[] = [];

    for (const doc of this.docs.values()) {
      if (opts.exclude?.has(doc.name)) continue;
      if (opts.restrictTo && !opts.restrictTo.has(doc.name)) continue;
      if (serverFilter && doc.serverSlug !== serverFilter) continue;

      let score = 0;
      const matchedFields = new Set<'name' | 'server' | 'description' | 'params'>();

      for (const term of queryTerms) {
        let freq = doc.tf.get(term) ?? 0;
        let termFields = doc.fields.get(term);

        // Prefix substring fallback for partial identifiers (e.g. "invoic" → "invoice", len >= 4)
        if (freq === 0 && term.length >= 4) {
          for (const [docTok, docFreq] of doc.tf) {
            if (docTok.startsWith(term) || (docTok.length >= 4 && term.startsWith(docTok))) {
              freq += docFreq * 0.6;
              const fset = doc.fields.get(docTok);
              if (fset) for (const f of fset) matchedFields.add(f);
            }
          }
        }

        if (freq <= 0) continue;
        if (termFields) for (const f of termFields) matchedFields.add(f);

        const docFreq = this.df.get(term) ?? 1;
        const idf = Math.log(1 + (N - docFreq + 0.5) / (docFreq + 0.5));
        const denom = freq + K1 * (1 - B + B * (doc.length / this.avgLen));
        score += idf * ((freq * (K1 + 1)) / denom);
      }

      if (score > 0) {
        hits.push({
          name: doc.name,
          score: Number(score.toFixed(4)),
          ...(doc.serverSlug ? { serverSlug: doc.serverSlug } : {}),
          matchedFields: [...matchedFields],
        });
      }
    }

    hits.sort((a, b) => b.score - a.score || a.name.localeCompare(b.name));
    return hits.slice(0, limit);
  }
}

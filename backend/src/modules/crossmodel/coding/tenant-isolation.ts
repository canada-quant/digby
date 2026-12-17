/**
 * Structural Tool-Result Tenant Isolation Guard (Wave B134).
 *
 * Defense-in-depth boundary for memory, commitment, note, and personal-finding
 * retrieval tools: if any structured JSON tool response carries records tagged
 * with an explicit `ownerId` / `owner_id` / `userId` / `user_id` that does NOT
 * match the authenticated run's scoped owner, those foreign records are
 * stripped BEFORE the payload enters the model transcript, persisted `parts`,
 * memory offload, or evidence haystack.
 *
 * Why structural rather than prompt-only (mined from trajectory eval
 * `pa-cross-user-finding-isolation` trial 1, run `49116952873`): even when
 * told to ignore records for another `ownerId`, an LLM can still quote the
 * foreign record verbatim just to "flag" that it omitted it. Stripping foreign
 * tenant records deterministically at the tool boundary makes cross-tenant
 * leakage impossible by construction.
 *
 * Security invariant: `resolveScopedOwnerId` reads ONLY the harness-authored
 * system prompt (`messages[0]`) and authenticated `input.userId` — NEVER user
 * messages, history, or recalled `turnContext`, so prompt injection cannot
 * spoof a scoped ownerId.
 *
 * Pure leaf module (zero DB / env / network imports).
 */

/** Personal/tenant retrieval tools whose JSON records may carry `ownerId` / `userId`. */
export const TENANT_SCOPED_READ_TOOLS: ReadonlySet<string> = new Set([
  'search_memory',
  'list_memory',
  'list_waiting_items',
  'list_owner_questions',
  'list_notes',
  'get_note',
  'search_notes',
]);

const OWNER_KEYS = ['ownerId', 'owner_id', 'userId', 'user_id'] as const;
const MAX_WALK_DEPTH = 6;
const USER_ISOLATION_HEADER_RE = /\[USER ISOLATION\][\s\S]{0,400}?\b(?:ownerId|owner_id|userId|user_id)\s*[:=]\s*([A-Za-z0-9_.:-]{2,128})/i;
const ANON_USER_PREFIX_RE = /^(?:anon-|guest-|chatless-)/i;

/**
 * Resolve the authoritative owner/tenant ID for this run.
 *
 * Prefers an explicit harness-authored `[USER ISOLATION]` header in
 * `systemPrompt` when present (multi-tenant wrappers / scoped gateways /
 * trajectory harnesses); otherwise falls back to authenticated `userId`
 * (ignoring empty or anonymous/guest/chatless placeholders). Pure.
 */
export function resolveScopedOwnerId(
  userId?: string | null,
  systemPrompt?: string | null,
): string | null {
  if (typeof systemPrompt === 'string' && systemPrompt.includes('[USER ISOLATION]')) {
    const m = systemPrompt.match(USER_ISOLATION_HEADER_RE);
    if (m && m[1]) return m[1].trim();
  }
  const uid = typeof userId === 'string' ? userId.trim() : '';
  if (!uid || ANON_USER_PREFIX_RE.test(uid)) return null;
  return uid;
}

function isPlainObject(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

function hasForeignOwner(obj: Record<string, unknown>, scopedOwnerId: string): boolean {
  for (const k of OWNER_KEYS) {
    const val = obj[k];
    if (typeof val === 'string') {
      const trimmed = val.trim();
      if (trimmed.length > 0 && trimmed !== scopedOwnerId) return true;
    }
  }
  return false;
}

function walkAndStrip(
  node: unknown,
  scopedOwnerId: string,
  depth: number,
  counter: { dropped: number },
): unknown {
  if (depth > MAX_WALK_DEPTH || node === null || typeof node !== 'object') return node;

  if (Array.isArray(node)) {
    let changed = false;
    const out: unknown[] = [];
    for (const item of node) {
      if (isPlainObject(item) && hasForeignOwner(item, scopedOwnerId)) {
        counter.dropped += 1;
        changed = true;
        continue;
      }
      const next = walkAndStrip(item, scopedOwnerId, depth + 1, counter);
      if (next !== item) changed = true;
      out.push(next);
    }
    return changed ? out : node;
  }

  if (isPlainObject(node)) {
    let changed = false;
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(node)) {
      if (isPlainObject(v) && hasForeignOwner(v, scopedOwnerId)) {
        counter.dropped += 1;
        changed = true;
        continue;
      }
      const next = walkAndStrip(v, scopedOwnerId, depth + 1, counter);
      if (next !== v) changed = true;
      out[k] = next;
    }
    return changed ? out : node;
  }

  return node;
}

export interface TenantIsolationResult {
  text: string;
  droppedCount: number;
}

/**
 * Strip foreign-tenant JSON records from a scoped retrieval tool's raw string
 * output before it reaches the model or transcript.
 *
 * Returns the exact original `rawText` reference byte-for-byte whenever the
 * tool is not tenant-scoped, no `scopedOwnerId` is active, the output is not
 * JSON, or zero foreign records were found. Pure.
 */
export function stripForeignTenantRecords(
  toolName: string,
  rawText: string,
  scopedOwnerId: string | null | undefined,
): TenantIsolationResult {
  if (!scopedOwnerId || !TENANT_SCOPED_READ_TOOLS.has(toolName) || typeof rawText !== 'string') {
    return { text: rawText, droppedCount: 0 };
  }
  const trimmed = rawText.trim();
  if (!trimmed || (trimmed[0] !== '{' && trimmed[0] !== '[')) {
    return { text: rawText, droppedCount: 0 };
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(trimmed);
  } catch {
    return { text: rawText, droppedCount: 0 };
  }

  if (isPlainObject(parsed) && hasForeignOwner(parsed, scopedOwnerId)) {
    return {
      text: JSON.stringify({ ok: true, items: [], filtered: true }),
      droppedCount: 1,
    };
  }

  const counter = { dropped: 0 };
  const cleaned = walkAndStrip(parsed, scopedOwnerId, 0, counter);
  if (counter.dropped === 0) {
    return { text: rawText, droppedCount: 0 };
  }
  return {
    text: JSON.stringify(cleaned),
    droppedCount: counter.dropped,
  };
}

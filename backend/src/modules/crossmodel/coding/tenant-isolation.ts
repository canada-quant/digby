/**
 * Structural Tool-Result Tenant Isolation Guard (Wave B134).
 *
 * Defense-in-depth boundary for personal/tenant retrieval tools: if any
 * structured JSON tool response carries records tagged with an explicit
 * `ownerId` / `owner_id` / `userId` / `user_id` that does NOT match the
 * authenticated run's owner (`input.userId`), those foreign records are
 * stripped BEFORE the payload enters the read cache, intent journal,
 * finish-run receipts, memory offload, persisted `parts`, or model messages.
 *
 * Coverage & scope:
 *   - Both plain chat turns (`chat-agent.service.ts` → `runCodingAgent`) and
 *     coding/supervisor runs execute tools through `coding/agent.ts`'s unified
 *     loop (`agentLoopBody`), so wiring `stripForeignTenantRecords` there
 *     guards every shipped tool loop.
 *   - Operates as a structural JSON defense-in-depth layer on responses
 *     carrying explicit owner/user ID fields; database queries remain the
 *     primary tenant boundary, and plain-text renderers pass through untouched.
 *
 * Security invariant: `resolveScopedOwnerId` trusts ONLY the authenticated
 * `input.userId` — NEVER system prompt text (which composes user-registered
 * MCP server metadata and user-installed skills), user messages, history, or
 * recalled context — so prompt injection or MCP metadata poisoning can never
 * spoof or invert the scoped owner ID.
 *
 * Pure leaf module (zero DB / env / network imports).
 */

/** Shipped personal/tenant retrieval tools whose JSON records may carry `ownerId` / `userId`. */
export const TENANT_SCOPED_READ_TOOLS: ReadonlySet<string> = new Set([
  'search_memory',
  'list_memory',
  'list_owner_questions',
  'list_notes',
  'read_note',
  'recall_past_chats',
  'list_learnings',
  'query_knowledge_graph',
  'list_canvases',
  'list_chat_uploads',
  'search_chats',
]);

const OWNER_KEYS = ['ownerId', 'owner_id', 'userId', 'user_id'] as const;
const MAX_WALK_DEPTH = 6;
const ANON_USER_PREFIX_RE = /^(?:anon-|guest-|chatless-)/i;

/**
 * Resolve the authoritative owner/tenant ID for this run from the
 * authenticated `userId` only (ignoring empty or anonymous/guest/chatless
 * placeholders). Never parses prompt text. Pure.
 */
export function resolveScopedOwnerId(userId?: string | null): string | null {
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

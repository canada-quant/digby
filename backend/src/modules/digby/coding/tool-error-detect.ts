/**
 * Unified tool soft-error & empty-search detector (Wave B Tool Hardening).
 *
 * Pure leaf (zero Prisma/Redis/env imports — keyless-Jest-safe). Shared by:
 *   - `evals/external-harness-bridge.ts` (External MCP / GAIA2 / EnterpriseOps / AgentDojo tools)
 *   - `user-mcp/user-mcp.service.ts` (User-added MCP servers in production)
 *   - `coding/finish-run.ts` (External mutation receipt integrity)
 *
 * Many real-world MCP servers return HTTP 200 with `isError: false` while
 * stuffing parameter validation errors or API error envelopes inside
 * `content[0].text` (e.g. `"To set backgroundColor/foregroundColor you must
 * set colorRgbFormat=true"` or `{"detail": "Group not found"}`). Detecting
 * these conservatively prevents silent partial writes and false-success claims
 * without false-positiving on real data records or prose.
 */

export interface SoftToolErrorResult {
  isSoftError: boolean;
  reason: string | null;
  extractedText: string;
}

const SUBSTANTIVE_DATA_KEYS = new Set([
  'data', 'items', 'results', 'records', 'entries', 'messages', 'emails',
  'events', 'files', 'tasks', 'issues', 'users', 'contacts', 'calendars',
  'id', 'etag', 'kind', 'url', 'htmlLink',
]);

const EXPLICIT_TEXT_ERROR_RE =
  /^(?:❌\s*)+|^(?:API\s+Error\s*\[|Error:|ToolError:|ValidationError:|Validation\s+errors?:|\d+\s+validation\s+errors?\s+for\s+[A-Za-z_][A-Za-z0-9_.-]*|Failed\s+to\s+(?:create|update|delete|remove|send|schedule|fetch|get|list|find|read|write|parse|validate|execute)\b[^.\n]{0,80}:|Error\s+(?:creating|updating|deleting|sending|fetching|reading|writing|parsing|validating|executing)\b[^.\n]{0,80}:|ValueError:|TypeError:|KeyError:|RuntimeError:|PermissionError:|SyntaxError:|JSONDecodeError:|\[TOOL ERROR\])/i;

/**
 * Short, standalone single-line/two-line parameter or precondition rejections
 * returned as plain text (never matched against multi-paragraph prose, emails,
 * or structured JSON objects).
 */
const SHORT_PLAIN_REJECTION_RE =
  /^(?:to\s+[^.!?\n]{3,120}\s+you\s+must\s+set\b|you\s+must\s+(?:set|provide|specify|include|pass)\b|missing\s+required\s+(?:field|param|parameter|argument)s?\b|invalid\s+(?:param|parameter|argument|value|format|date|timestamp|id)\b|cannot\s+(?:set|create|update|delete|modify|send|schedule|find)\b|[^.!?\n]{2,80}\s+(?:is\s+required|must\s+be\s+a\s+valid|can't\s+be\s+left\s+empty|cannot\s+be\s+empty)\b)/i;

const EMPTY_SEARCH_TOOL_RE =
  /(?:^|[_-])(search|find|lookup|query|grep)(?:$|[_-])|(?:^|__|mcp_[a-z0-9_-]+_)(?:get|fetch|load|resolve)_[a-z0-9_]+_(?:by|using)_/i;

/**
 * List / plural-collection read tools (e.g. `list_drafts`, `list_files`,
 * `list_messages`, `list_skills`, `get_topic_details`, `mcp_hr_get_cases`)
 * that act as search queries when called with a non-empty string filter
 * parameter (`q`, `query`, `name`, `filter`, etc.), without false-positiving
 * on parent-ID sweeps such as `list_comments({ fileId })` or unfiltered
 * `list_drafts({})`.
 */
const FILTERED_LIST_TOOL_RE =
  /(?:^|[_-])list(?:$|[_-])|(?:^|__|mcp_[a-z0-9_-]+_)(?:get|fetch)_[a-z0-9_]+s$/i;

const SEARCH_FILTER_ARG_KEYS = new Set([
  'q', 'query', 'search', 'filter', 'name', 'keyword', 'keywords',
  'term', 'pattern', 'subject', 'title', 'email', 'text',
]);

/** True when `args` carries a non-empty string search/filter parameter. Pure. */
export function hasSearchFilterArg(args?: Record<string, unknown>): boolean {
  if (!args || typeof args !== 'object') return false;
  for (const [k, v] of Object.entries(args)) {
    if (SEARCH_FILTER_ARG_KEYS.has(k.toLowerCase()) && typeof v === 'string' && v.trim().length > 0) {
      return true;
    }
  }
  return false;
}

const EMPTY_SEARCH_TEXT_RE =
  /^(?:(?:ValueError:\s*)?No\s+[a-z0-9 _-]{1,40}\s+found\b|0\s+(?:results?|matches?|items?|emails?|events?|files?|messages?|contacts?)\b|No\s+(?:matching\s+)?(?:results?|matches?|items?|records?)\b)/i;

const NEGATIVE_LOOKUP_NOT_FOUND_RE =
  /\b(?:not\s+found|does\s+not\s+exist|no\s+such\s+[a-z0-9 _-]{1,30}|not\s+registered)\b/i;

const SCHEMA_OR_PERM_ERROR_RE =
  /\b(?:required|invalid|missing|pydantic|validation|syntax|forbidden|unauthorized|denied|unexpected|mismatch|typeerror|value_error)\b/i;

function isCleanNegativeLookupText(text: string): boolean {
  const trimmed = text.replace(/^\[TOOL ERROR\]\s*/i, '').trim();
  if (!trimmed || trimmed.length > 320) return false;
  if (SCHEMA_OR_PERM_ERROR_RE.test(trimmed)) return false;
  return EMPTY_SEARCH_TEXT_RE.test(trimmed) || NEGATIVE_LOOKUP_NOT_FOUND_RE.test(trimmed);
}

function unwrapMcpContentText(parsed: Record<string, unknown>): string | null {
  if (!Array.isArray(parsed.content)) return null;
  const parts: string[] = [];
  for (const item of parsed.content) {
    if (item && typeof item === 'object' && typeof (item as any).text === 'string') {
      parts.push((item as any).text as string);
    }
  }
  return parts.length > 0 ? parts.join('\n') : null;
}

function inspectJsonObjectError(obj: Record<string, unknown>): string | null {
  if (obj.isError === true) return 'mcp_isError';
  if (obj.ok === false) return 'json_ok_false';
  if (obj.success === false) return 'json_success_false';

  const statusCode = Number(
    obj.status_code ?? obj.statusCode ?? (obj.error && typeof obj.error === 'object' ? (obj.error as any).status_code ?? (obj.error as any).code : undefined),
  );
  if (Number.isFinite(statusCode) && statusCode >= 400 && statusCode < 600) {
    return `http_${statusCode}`;
  }

  const keys = Object.keys(obj);
  const hasSubstantiveData = keys.some((k) => SUBSTANTIVE_DATA_KEYS.has(k) && obj[k] !== null && obj[k] !== undefined);

  if (!hasSubstantiveData) {
    if (typeof obj.error === 'string' && obj.error.trim().length > 0) {
      return 'json_error_string';
    }
    if (obj.error === true) {
      const hasErrMsg =
        (typeof obj.message === 'string' && obj.message.trim().length > 0) ||
        (typeof obj.error_code === 'string' && obj.error_code.trim().length > 0) ||
        (typeof obj.code === 'string' && obj.code.trim().length > 0);
      if (hasErrMsg) return 'json_error_bool';
    }
    if (obj.error && typeof obj.error === 'object' && !Array.isArray(obj.error)) {
      const errObj = obj.error as Record<string, unknown>;
      if (typeof errObj.message === 'string' && errObj.message.trim().length > 0) {
        return 'json_error_object';
      }
    }
    // FastAPI / Pydantic / ServiceNow-style validation or error envelopes:
    //   {"detail": "..."} | {"detail": [{type, loc, msg}]} | {"detail": {error: true, error_code, message}}
    if (keys.length <= 3 && 'detail' in obj) {
      if (typeof obj.detail === 'string' && /\b(not found|invalid|required|error|denied|forbidden|unauthorized|missing|must|failed|cannot|does not exist)\b/i.test(obj.detail)) {
        return 'fastapi_detail_string';
      }
      if (
        Array.isArray(obj.detail) &&
        obj.detail.length > 0 &&
        obj.detail.every((d) => d && typeof d === 'object' && ('msg' in (d as any) || 'loc' in (d as any)))
      ) {
        return 'pydantic_validation_detail';
      }
      if (obj.detail && typeof obj.detail === 'object' && !Array.isArray(obj.detail)) {
        const d = obj.detail as Record<string, unknown>;
        const detailErrFlag = d.error === true || (typeof d.error === 'string' && d.error.trim().length > 0);
        const detailErrCode = typeof d.error_code === 'string' && d.error_code.trim().length > 0;
        const detailErrMsg =
          typeof d.message === 'string' &&
          /\b(not found|invalid|required|error|denied|forbidden|unauthorized|missing|must|failed|cannot|does not exist)\b/i.test(d.message);
        if (detailErrFlag || detailErrCode || (detailErrMsg && typeof d.code === 'string' && d.code.trim().length > 0)) {
          return 'fastapi_detail_object';
        }
      }
    }
    // Single-object Pydantic/FastAPI error envelope: {type: "value_error.*", loc: [...], msg: "..."}
    if (
      keys.length <= 5 &&
      typeof obj.type === 'string' &&
      /(?:error|missing|invalid|not_found|parsing|too_short|too_long)/i.test(obj.type) &&
      Array.isArray(obj.loc) &&
      typeof obj.msg === 'string' &&
      obj.msg.trim().length > 0
    ) {
      return 'pydantic_validation_object';
    }
  }

  return null;
}

function inspectPlainTextError(text: string): string | null {
  const trimmed = text.trim();
  if (!trimmed) return null;
  if (EXPLICIT_TEXT_ERROR_RE.test(trimmed)) return 'explicit_error_prefix';
  // Only apply short-rejection heuristic to concise non-JSON plain text (<= 280 chars, <= 3 lines)
  if (trimmed.length <= 280 && !trimmed.startsWith('{') && !trimmed.startsWith('[')) {
    const lineCount = trimmed.split('\n').filter((l) => l.trim().length > 0).length;
    if (lineCount <= 3 && SHORT_PLAIN_REJECTION_RE.test(trimmed)) {
      return 'plain_validation_rejection';
    }
  }
  return null;
}

const UNTRUSTED_MCP_FRAME_RE =
  /^\[MCP · ([^\n]+)\]\r?\n\[UNTRUSTED MCP OUTPUT[^\n]*\]\r?\n([\s\S]*?)\r?\n\[END UNTRUSTED MCP OUTPUT\]\s*$/;
const MCP_SERVER_UNAVAILABLE_RE = /^MCP SERVER UNAVAILABLE — /;

/**
 * Wave B145: Unwrap `frameUntrustedMcpOutput(...)` envelopes authored by
 * `user-mcp.service.ts` (Wave B37) so production `ToolLoopHygieneTracker`,
 * `detectSoftToolError`, and `isEmptySearchResult` see through the untrusted
 * delimiter fence to both header error flags (`tool_error`, `rpc_error`,
 * `MCP SERVER UNAVAILABLE`) and the inner JSON/text payload. Pure.
 */
export function unwrapUntrustedMcpFrame(raw: string): {
  framed: boolean;
  headerErrorReason: string | null;
  innerBody: string;
} {
  const s = String(raw ?? '').trim();
  if (MCP_SERVER_UNAVAILABLE_RE.test(s)) {
    return { framed: true, headerErrorReason: 'mcp_server_unavailable', innerBody: s };
  }
  const m = UNTRUSTED_MCP_FRAME_RE.exec(s);
  if (!m) return { framed: false, headerErrorReason: null, innerBody: s };
  const header = m[1];
  const innerBody = m[2].trim();
  if (/— the TOOL reported an error\s*$/.test(header)) {
    return { framed: true, headerErrorReason: 'mcp_framed_tool_error', innerBody };
  }
  if (/— the server rejected the call\s*$/.test(header)) {
    return { framed: true, headerErrorReason: 'mcp_framed_rpc_error', innerBody };
  }
  return { framed: true, headerErrorReason: null, innerBody };
}

/**
 * Inspect a raw tool result string (either plain text, JSON/MCP envelope, or
 * Wave B37 framed `[MCP · ...] [UNTRUSTED MCP OUTPUT]` envelope) for silent
 * soft errors that were returned without `isError: true`.
 */
export function detectSoftToolError(raw: string): SoftToolErrorResult {
  const sRaw = String(raw ?? '').trim();
  if (!sRaw) return { isSoftError: false, reason: null, extractedText: '' };

  const frame = unwrapUntrustedMcpFrame(sRaw);
  if (frame.headerErrorReason) {
    return { isSoftError: true, reason: frame.headerErrorReason, extractedText: frame.innerBody };
  }
  const s = frame.framed ? frame.innerBody : sRaw;
  if (!s) return { isSoftError: false, reason: null, extractedText: '' };

  let extracted = s;
  if (s.startsWith('{')) {
    try {
      const parsed = JSON.parse(s);
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
        const obj = parsed as Record<string, unknown>;
        const topErr = inspectJsonObjectError(obj);
        const unwrapped = unwrapMcpContentText(obj);
        if (unwrapped !== null) extracted = unwrapped.trim();
        if (topErr) {
          return { isSoftError: true, reason: topErr, extractedText: extracted };
        }
        // Inspect unwrapped MCP content text (both JSON and plain-text shapes)
        if (unwrapped !== null && extracted) {
          if (extracted.startsWith('{')) {
            try {
              const inner = JSON.parse(extracted);
              if (inner && typeof inner === 'object' && !Array.isArray(inner)) {
                const innerErr = inspectJsonObjectError(inner as Record<string, unknown>);
                if (innerErr) return { isSoftError: true, reason: innerErr, extractedText: extracted };
              }
            } catch {
              // Fall through to plain-text check
            }
          }
          const plainErr = inspectPlainTextError(extracted);
          if (plainErr) return { isSoftError: true, reason: plainErr, extractedText: extracted };
        }
        return { isSoftError: false, reason: null, extractedText: extracted };
      }
    } catch {
      // Not valid JSON — inspect as plain text below
    }
  }

  const plainErr = inspectPlainTextError(extracted);
  if (plainErr) return { isSoftError: true, reason: plainErr, extractedText: extracted };
  return { isSoftError: false, reason: null, extractedText: extracted };
}

const EXPLICIT_NOT_FOUND_CODE_RE = /^(?:RESOURCE_)?NOT_FOUND$|^404$/i;
const EXPLICIT_NOT_FOUND_TYPE_RE = /(?:^|[._-])not_found$/i;

function extractLookupErrorSignal(obj: Record<string, unknown>): { message: string; isExplicitNotFoundCode: boolean } {
  if (typeof obj.detail === 'string') {
    return { message: obj.detail, isExplicitNotFoundCode: false };
  }
  if (obj.detail && typeof obj.detail === 'object' && !Array.isArray(obj.detail)) {
    const d = obj.detail as Record<string, unknown>;
    const code = String(d.error_code ?? d.code ?? '').trim();
    const message = typeof d.message === 'string' ? d.message : '';
    const isExplicitNotFoundCode = EXPLICIT_NOT_FOUND_CODE_RE.test(code);
    if (message || isExplicitNotFoundCode) {
      return { message, isExplicitNotFoundCode };
    }
  }
  if (typeof obj.error === 'string') {
    return { message: obj.error, isExplicitNotFoundCode: false };
  }
  if (obj.error && typeof obj.error === 'object' && !Array.isArray(obj.error)) {
    const e = obj.error as Record<string, unknown>;
    const code = String(e.error_code ?? e.code ?? '').trim();
    const message = typeof e.message === 'string' ? e.message : '';
    const isExplicitNotFoundCode = EXPLICIT_NOT_FOUND_CODE_RE.test(code);
    if (message || isExplicitNotFoundCode) {
      return { message, isExplicitNotFoundCode };
    }
  }
  const topCode = String(obj.error_code ?? obj.code ?? '').trim();
  const topNotFound = EXPLICIT_NOT_FOUND_CODE_RE.test(topCode);
  if (topNotFound || (obj.error === true && typeof obj.message === 'string')) {
    return { message: typeof obj.message === 'string' ? obj.message : '', isExplicitNotFoundCode: topNotFound };
  }
  if (typeof obj.type === 'string' && EXPLICIT_NOT_FOUND_TYPE_RE.test(obj.type.trim())) {
    const message = typeof obj.msg === 'string' ? obj.msg : (typeof obj.message === 'string' ? obj.message : '');
    return { message, isExplicitNotFoundCode: true };
  }
  return { message: '', isExplicitNotFoundCode: false };
}

function isStructuredNegativeLookup(obj: Record<string, unknown>): boolean {
  const sig = extractLookupErrorSignal(obj);
  if (sig.isExplicitNotFoundCode) {
    return !sig.message || !SCHEMA_OR_PERM_ERROR_RE.test(sig.message);
  }
  return Boolean(sig.message) && isCleanNegativeLookupText(sig.message);
}

/**
 * True when a search/find/lookup/query tool (or a filtered list/plural-get
 * collection tool called with a search/filter argument) returned an empty
 * result set or a "No <items> found" / NOT_FOUND lookup response. Used by
 * ToolLoopHygieneTracker to break repetitive narrow-search thrashing loops.
 */
export function isEmptySearchResult(
  toolName: string,
  raw: string,
  args?: Record<string, unknown>,
): boolean {
  const name = String(toolName ?? '');
  const isSearchTool = EMPTY_SEARCH_TOOL_RE.test(name)
    || (FILTERED_LIST_TOOL_RE.test(name) && hasSearchFilterArg(args));
  if (!isSearchTool) return false;
  const rawTrimmed = String(raw ?? '').trim();
  const frame = unwrapUntrustedMcpFrame(rawTrimmed);
  // Transport outages and JSON-RPC protocol rejections are never empty searches.
  if (
    frame.headerErrorReason === 'mcp_server_unavailable' ||
    frame.headerErrorReason === 'mcp_framed_rpc_error'
  ) {
    return false;
  }
  const s = (frame.framed ? frame.innerBody : rawTrimmed).trim().replace(/^\[TOOL ERROR\]\s*/i, '');
  if (!s) return true;

  let text = s;
  if (s.startsWith('{') || s.startsWith('[')) {
    try {
      const parsed = JSON.parse(s);
      if (Array.isArray(parsed)) return parsed.length === 0;
      if (parsed && typeof parsed === 'object') {
        const obj = parsed as Record<string, unknown>;
        const unwrapped = unwrapMcpContentText(obj);
        if (unwrapped !== null) {
          text = unwrapped.trim();
          if (!text || text === '[]' || text === '{}') return true;
          if (text.startsWith('{') || text.startsWith('[')) {
            try {
              const inner = JSON.parse(text);
              if (Array.isArray(inner)) return inner.length === 0;
              if (inner && typeof inner === 'object') {
                const innerObj = inner as Record<string, unknown>;
                if (objectHasOnlyEmptyCollections(innerObj)) return true;
                if (isStructuredNegativeLookup(innerObj)) return true;
              }
            } catch { /* check text below */ }
          }
        } else {
          if (objectHasOnlyEmptyCollections(obj)) return true;
          if (isStructuredNegativeLookup(obj)) return true;
        }
      }
    } catch { /* check plain text */ }
  }

  return isCleanNegativeLookupText(text);
}

const EMPTY_COUNT_KEYS = new Set([
  'count',
  'total',
  'totalCount',
  'total_count',
  'totalResults',
  'resultSizeEstimate',
]);

function objectHasOnlyEmptyCollections(obj: Record<string, unknown>): boolean {
  const keys = Object.keys(obj);
  if (keys.length === 0) return true;
  let sawCollection = false;
  for (const k of keys) {
    const v = obj[k];
    if (Array.isArray(v)) {
      sawCollection = true;
      if (v.length > 0) return false;
    } else if (EMPTY_COUNT_KEYS.has(k)) {
      if (typeof v === 'number' && v > 0) return false;
      if (v === 0) sawCollection = true;
    }
  }
  return sawCollection;
}

const UNEXECUTED_HARNESS_REFUSAL_RE =
  /^\[(?:tool call rejected\]|command REFUSED\b|INFRA\]|HARNESS NOTICE\b)/i;

/**
 * True when a harness-authored tool result reports that the tool call NEVER
 * executed (malformed/truncated JSON arguments, pre-execution command refusal,
 * container transport death, or harness intercept).
 *
 * Wave B47: `looksLikeToolFailure` intentionally exempts several of these from
 * the derail-breaker streak (e.g., severed JSON args / `[INFRA]`), which caused
 * `ToolLoopHygieneTracker` in `agent.ts` to record rejected unexecuted calls
 * with `{}` args as "already succeeded" and emit false `[HARNESS NOTE — DUPLICATE
 * ACTION]` warnings on retries. Kept separate so derail-breaker pins stay intact.
 */
export function isUnexecutedHarnessRefusal(raw: string): boolean {
  const s = String(raw ?? '').trimStart();
  if (!s) return false;
  return UNEXECUTED_HARNESS_REFUSAL_RE.test(s);
}

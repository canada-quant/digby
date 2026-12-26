/**
 * Plain-chat & agent tool telemetry classifier (R4).
 *
 * Pure leaf (zero Prisma / Redis / config/env imports — safe in bare Jest workers).
 * Consumed by:
 *   - `coding/agent.ts` to stamp `{ ok, errorClass?, durationMs? }` on every
 *     persisted `tool_result` part and attach `toolSummary` to `AgentRunResult`.
 *   - `chat-agent/chat-agent.service.ts` to persist `metadata.toolSummary` on
 *     `CrossModelMessage` and emit sparse anomaly-only `plain_tool_failure`
 *     `LoopMetric` rows when `failed > 0`.
 *   - Nightly audit & UX friction sensors to aggregate real-user tool failures
 *     at scale without shipping message prose or PII.
 */

import { detectSoftToolError, isUnexecutedHarnessRefusal } from '../coding/tool-error-detect';

export type ToolErrorClass =
  | 'infra'
  | 'auth'
  | 'rate_limit'
  | 'validation'
  | 'timeout'
  | 'not_found'
  | 'refused'
  | 'soft_error';

export const TOOL_ERROR_CLASSES: ReadonlySet<ToolErrorClass> = new Set([
  'infra',
  'auth',
  'rate_limit',
  'validation',
  'timeout',
  'not_found',
  'refused',
  'soft_error',
]);

export interface ToolPartStatus {
  ok: boolean;
  errorClass?: ToolErrorClass;
  durationMs?: number;
}

export interface TurnToolSummaryEntry {
  n: number;
  fail: number;
  errorClass?: ToolErrorClass;
}

export interface TurnToolSummary {
  total: number;
  failed: number;
  /** Per-tool breakdown capped at 12 tools (failing tools prioritized). */
  byTool: Record<string, TurnToolSummaryEntry>;
}

/** Structural subset of `MessagePart` accepted without circular imports. */
export interface ToolResultLikePart {
  type?: string;
  name?: unknown;
  ok?: unknown;
  errorClass?: unknown;
  result?: unknown;
  durationMs?: unknown;
  [k: string]: unknown;
}

export interface PlainToolFailureMeta {
  lane: string;
  guest: boolean;
  model: string;
  totalCalls: number;
  failedCalls: number;
  /** Capped at 6 distinct failing tools; zero user prose. */
  failedTools: Array<{ tool: string; errorClass: ToolErrorClass }>;
}

export const TURN_TOOL_SUMMARY_MAX_TOOLS = 12;
export const PLAIN_TOOL_FAILURE_MAX_TOOLS = 6;

const TIMEOUT_RE =
  /\b(?:timed?\s*out|timeout|deadline\s+exceeded|ETIMEDOUT|ESOCKETTIMEDOUT|AbortError|exceeded\s+\d+\s*(?:ms|s|sec|seconds?|min|minutes?)|HTTP\s*(?:408|504)|status(?:\s*code)?[\s:=]+(?:408|504))\b/i;

const INFRA_RE =
  /^\[INFRA\]|^MCP SERVER UNAVAILABLE\b|\b(?:ECONNREFUSED|ECONNRESET|ENOTFOUND|EAI_AGAIN|EPIPE|EHOSTUNREACH|socket\s+hang\s+up|service\s+(?:is\s+)?(?:temporarily\s+)?unavailable|bad\s+gateway|internal\s+server\s+error|upstream\s+(?:error|connect|disconnect)|network\s+error|fetch\s+failed|container\b[^\n]{0,40}\bnot\s+running|no\s+such\s+container|HTTP\s*50[023]|status(?:\s*code)?[\s:=]+50[023])\b/i;

const RATE_LIMIT_RE =
  /\b(?:rate[\s_-]*limit(?:ed|ing)?|too\s+many\s+requests|quota\s+(?:exceeded|exhausted|reached|window)|cap\s*\d+\s*(?:\/|per\s*)(?:hour|day|min(?:ute)?)|HTTP\s*429|status(?:\s*code)?[\s:=]+429)\b/i;

const AUTH_RE =
  /\b(?:unauthori[sz]ed|forbidden|invalid[\s_-]*(?:api[\s_-]*key|token|credentials?|signature)|missing_scopes|not\s+connected|re-?authenticate|token\s+(?:expired|revoked)|access\s+denied|permission\s+denied|auth(?:entication)?\s+(?:failed|required|error)|HTTP\s*40[13]|status(?:\s*code)?[\s:=]+40[13])\b/i;

const VALIDATION_RE =
  /^\[tool call rejected\]|\b(?:ValidationError|ValueError|TypeError|SyntaxError|JSONDecodeError|pydantic|validation\s+errors?|missing\s+required\s+(?:field|param|parameter|argument)s?|invalid\s+(?:param|parameter|argument|value|format|date|timestamp|id|json)|must\s+be\s+a\s+valid|cannot\s+be\s+empty|can't\s+be\s+left\s+empty|you\s+must\s+(?:set|provide|specify|include|pass)|malformed\s+(?:json|arguments?)|HTTP\s*(?:400|422)|status(?:\s*code)?[\s:=]+(?:400|422))\b/i;

const NOT_FOUND_RE =
  /\b(?:ENOENT|not\s+found|does\s+not\s+exist|no\s+such\s+(?:file|directory|resource|chat|project|ticket|record|user|message)|HTTP\s*404|status(?:\s*code)?[\s:=]+404|404\s+Not\s+Found)\b/i;

const REFUSED_RE =
  /^(?:\[command REFUSED\b|BLOCKED\b|AUTO-DENIED\b|REFUSED\b|Blocked in PLAN mode\b|The user DENIED\b)|\b(?:do\s+not\s+retry\s+this\s+run|staged\s+for\s+confirmation|confirmation\s+required|cap\s+reached|policy\s+refus(?:ed|al)|command\s+refused)\b/i;

/**
 * Structural web/search failure envelopes that return cleanly as prose rather
 * than throwing or matching generic JSON soft-error wrappers. Detecting these
 * here keeps both `metadata.toolSummary` and sparse `plain_tool_failure`
 * nightly telemetry honest when `web_pipe`, `search_engine`, or
 * `scrape_as_markdown` fail or time out.
 */
const WEB_TOOL_FAILURE_HEAD_RE =
  /^(?:\[(?:scrape failed|unfetchable target|error\b|INFRA\b)|web_pipe\s+(?:found no sources|could not read any|search backend failed)|NOT RUN\s+[—-]\s+the (?:caller's lookup time limit|batch hit its)|Search failed:|Scrape failed:|unreadable\s+[—-]\s+scrape timed out)/i;

const WEB_TOOL_NAMES = new Set([
  'web_pipe',
  'search_engine',
  'scrape_as_markdown',
  'scrape_as_html',
  'scrape_batch',
  'fetch_url',
  'web_fetch',
  'youtube_pipe',
]);

function hasStructuralWebToolFailure(rawHead: string, toolName?: string): boolean {
  if (!rawHead) return false;
  if (WEB_TOOL_FAILURE_HEAD_RE.test(rawHead)) return true;
  if (toolName === 'web_pipe' && /\bNOT RUN\s+[—-]\s+the (?:caller's lookup time limit|batch hit its)\b/i.test(rawHead) && !/\bSOURCES?\b|\bhttps?:\/\//i.test(rawHead)) {
    return true;
  }
  if (toolName && WEB_TOOL_NAMES.has(toolName) && /^HTTP\s*(?:404|403|429|500|502|503|504)\b/i.test(rawHead)) {
    return true;
  }
  return false;
}

function sanitizeIdentifier(raw: unknown, maxLen = 80): string {
  return String(raw ?? '')
    .replace(/\u0000/g, '')
    .replace(/[\r\n\t]+/g, ' ')
    .trim()
    .slice(0, maxLen);
}

function normalizeDurationMs(durationMs: unknown): number | undefined {
  if (typeof durationMs !== 'number' || !Number.isFinite(durationMs) || durationMs < 0) return undefined;
  return Math.round(durationMs);
}

function isValidErrorClass(v: unknown): v is ToolErrorClass {
  return typeof v === 'string' && TOOL_ERROR_CLASSES.has(v as ToolErrorClass);
}

/**
 * Classify a tool call's outcome into `{ ok, errorClass?, durationMs? }`.
 * Pure; never throws; safe on arbitrary/binary strings.
 */
export function classifyToolResultStatus(
  rawStr: string,
  okForHygiene: boolean,
  durationMs?: number,
  toolName?: string,
): ToolPartStatus {
  const dur = normalizeDurationMs(durationMs);
  const head = String(rawStr ?? '').replace(/\u0000/g, '').trim().slice(0, 2000);
  const webFail = hasStructuralWebToolFailure(head, toolName);
  if (okForHygiene && !webFail) {
    return dur !== undefined ? { ok: true, durationMs: dur } : { ok: true };
  }

  const soft = detectSoftToolError(head);
  const sample = soft.extractedText ? soft.extractedText.slice(0, 2000) : head;

  let errorClass: ToolErrorClass = 'soft_error';
  if (TIMEOUT_RE.test(head) || TIMEOUT_RE.test(sample) || /\blookup time limit\b|\btime budget\b/i.test(head)) {
    errorClass = 'timeout';
  } else if (INFRA_RE.test(head) || INFRA_RE.test(sample) || soft.reason === 'mcp_server_unavailable') {
    errorClass = 'infra';
  } else if (RATE_LIMIT_RE.test(head) || RATE_LIMIT_RE.test(sample) || soft.reason === 'http_429') {
    errorClass = 'rate_limit';
  } else if (AUTH_RE.test(head) || AUTH_RE.test(sample) || soft.reason === 'http_401' || soft.reason === 'http_403') {
    errorClass = 'auth';
  } else if (
    VALIDATION_RE.test(head)
    || VALIDATION_RE.test(sample)
    || soft.reason === 'pydantic_validation_detail'
    || soft.reason === 'pydantic_validation_object'
    || soft.reason === 'plain_validation_rejection'
    || soft.reason === 'http_400'
    || soft.reason === 'http_422'
  ) {
    errorClass = 'validation';
  } else if (REFUSED_RE.test(head) || REFUSED_RE.test(sample) || isUnexecutedHarnessRefusal(head)) {
    errorClass = 'refused';
  } else if (NOT_FOUND_RE.test(head) || NOT_FOUND_RE.test(sample) || soft.reason === 'http_404') {
    errorClass = 'not_found';
  }

  return dur !== undefined ? { ok: false, errorClass, durationMs: dur } : { ok: false, errorClass };
}

/**
 * Aggregate all `tool_result` parts of a turn into a compact `TurnToolSummary`
 * (`byTool` capped at 12 tools, prioritizing failing tools so failures are never
 * evicted by passing read calls). Returns `undefined` when no tool_result parts exist.
 */
export function buildTurnToolSummary(
  parts: readonly ToolResultLikePart[] | null | undefined,
): TurnToolSummary | undefined {
  if (!Array.isArray(parts) || parts.length === 0) return undefined;

  const counts = new Map<string, { n: number; fail: number; errorClasses: Map<ToolErrorClass, number> }>();
  let total = 0;
  let failed = 0;

  for (const p of parts) {
    if (!p || typeof p !== 'object' || p.type !== 'tool_result') continue;
    const tool = sanitizeIdentifier(p.name);
    if (!tool) continue;

    total += 1;
    let isOk: boolean;
    let errorClass: ToolErrorClass | undefined;

    if (typeof p.ok === 'boolean') {
      isOk = p.ok;
      if (!isOk) {
        errorClass = isValidErrorClass(p.errorClass)
          ? p.errorClass
          : classifyToolResultStatus(String(p.result ?? ''), false).errorClass;
      }
    } else {
      const raw = String(p.result ?? '');
      const inferredOk =
        !detectSoftToolError(raw).isSoftError
        && !isUnexecutedHarnessRefusal(raw)
        && !hasStructuralWebToolFailure(raw.trim().slice(0, 2000), tool);
      isOk = inferredOk;
      if (!isOk) {
        errorClass = classifyToolResultStatus(raw, false, undefined, tool).errorClass;
      }
    }

    const entry = counts.get(tool) ?? { n: 0, fail: 0, errorClasses: new Map<ToolErrorClass, number>() };
    entry.n += 1;
    if (!isOk) {
      failed += 1;
      entry.fail += 1;
      const cls = errorClass ?? 'soft_error';
      entry.errorClasses.set(cls, (entry.errorClasses.get(cls) ?? 0) + 1);
    }
    counts.set(tool, entry);
  }

  if (total === 0) return undefined;

  // Prioritize failing tools first (desc by fail count), then total call volume, then name.
  const ranked = [...counts.entries()]
    .sort((a, b) => (b[1].fail - a[1].fail) || (b[1].n - a[1].n) || a[0].localeCompare(b[0]))
    .slice(0, TURN_TOOL_SUMMARY_MAX_TOOLS);

  const byTool: Record<string, TurnToolSummaryEntry> = {};
  for (const [tool, entry] of ranked) {
    let dominantClass: ToolErrorClass | undefined;
    if (entry.fail > 0 && entry.errorClasses.size > 0) {
      dominantClass = [...entry.errorClasses.entries()]
        .sort((a, b) => (b[1] - a[1]) || a[0].localeCompare(b[0]))[0][0];
    }
    byTool[tool] = dominantClass
      ? { n: entry.n, fail: entry.fail, errorClass: dominantClass }
      : { n: entry.n, fail: entry.fail };
  }

  return { total, failed, byTool };
}

/**
 * Build the sparse anomaly-only `plain_tool_failure` loop_metrics meta payload
 * from a turn's `TurnToolSummary`. Returns `null` when `failed === 0` (zero rows
 * emitted on healthy turns). Contains counts + tool/class labels only — zero user prose.
 */
export function buildPlainToolFailureMeta(
  summary: TurnToolSummary | null | undefined,
  opts: { lane?: string | null; guest?: boolean; model?: string | null } = {},
): PlainToolFailureMeta | null {
  if (!summary || summary.failed <= 0) return null;
  const failedTools = Object.entries(summary.byTool)
    .filter(([, v]) => v.fail > 0)
    .sort((a, b) => (b[1].fail - a[1].fail) || a[0].localeCompare(b[0]))
    .slice(0, PLAIN_TOOL_FAILURE_MAX_TOOLS)
    .map(([tool, v]) => ({
      tool: sanitizeIdentifier(tool),
      errorClass: v.errorClass ?? 'soft_error',
    }));
  if (failedTools.length === 0) return null;
  return {
    lane: sanitizeIdentifier(opts.lane || 'unknown', 32) || 'unknown',
    guest: Boolean(opts.guest),
    model: sanitizeIdentifier(opts.model || 'unknown', 80) || 'unknown',
    totalCalls: summary.total,
    failedCalls: summary.failed,
    failedTools,
  };
}

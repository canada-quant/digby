/**
 * INPUT BUDGET — the final pre-send measurement of a provider request.
 *
 * ── WHY ──────────────────────────────────────────────────────────────────
 * The agent loop's per-turn context was policed only by `compactMessages`
 * (compaction.ts), which cannot bound a request on its own:
 *
 *   1. it measures the TRANSCRIPT only — never the tool JSON schemas (the
 *      largest non-transcript part of a turn: ~200 tools, ~200k chars on a
 *      chat turn) and only as much of the composed system context as rides in
 *      `messages`;
 *   2. it returns messages unchanged below 70 % of its budget
 *      (compactionTriggerChars), so on a fresh chat — one user message — it
 *      never runs at all;
 *   3. its budget is a compaction policy in chars, not the model's window.
 *
 * So a small-window seat (a self-hosted 32k model, a 128k vendor model) could
 * be handed a request it can never accept, and the only recovery was a
 * reaction to the provider's 400.
 *
 * ── WHAT ─────────────────────────────────────────────────────────────────
 * ONE measurement immediately before the request leaves:
 *
 *   measured  = tokens(messages) + tokens(tool schemas)
 *   allowance = the seat's window − a safety margin − an output reserve
 *
 * The window must be KNOWN: the seat's stated window (ProviderConfig
 * .contextWindowTokens — probed, admin-declared, the endpoint's own
 * /model/info or GET /models answer, or the vendor-documented window), or one
 * the provider NAMED in an earlier rejection (learnedContextWindow). A seat
 * with neither — a built-in whose contextChars is a hand-set compaction budget,
 * or a guessed family / default sizing — has NO window here and the guard does
 * not act: an unknown window stays unknown rather than being read off the 160k
 * default floor (which would bound healthy requests at a limit nobody measured
 * and strip their tools). Compaction and the reactive size lanes own that case.
 *
 * Under the allowance the SAME array references come back (byte-identical
 * request; provider prefix caching depends on it). Over it, the payload is cut
 * in this order until it fits:
 *
 *   1. tool schemas OUTSIDE the pinned core, cheapest capability first
 *      (appended harness extras, connector writes, connector reads, platform
 *      actions, platform reads — provider-limits.ts toolTrimTier). These go
 *      before any conversation: under progressive tool disclosure a by-name
 *      call reloads a shed tool, while a dropped transcript message is gone;
 *   2. the OLDEST non-essential transcript messages — a tool-call turn always
 *      together with every result answering it, never half a pair; system /
 *      developer turns and the current user request are never dropped;
 *   3. the largest clippable messages (system, user — the current request
 *      included — and plain assistant text) head + tail with an explicit
 *      marker; tool results and tool-call turns are never clipped (half a
 *      pair, or mid-JSON, is a malformed request);
 *   4. last resort: pinned core schemas, largest first, then the whole list.
 *
 * If even that cannot fit (e.g. many images and no text), the result says
 * `overBudget` rather than inventing room. Stored history is never touched —
 * this is a read-only transform of the outbound arrays.
 */

import { toolTrimTier } from './provider-limits';
import { internalToolName } from './tool-scope';

/** Chars banked per token — deliberately pessimistic: chat text runs ~3.5–4
 *  chars/token, JSON tool results and code ~3, and a non-ASCII run (CJK,
 *  emoji) ~1 token per char. */
export const INPUT_BUDGET_CHARS_PER_TOKEN = 3;

/** Room kept free for the model's reply: a fraction of the window, clamped. */
export const INPUT_BUDGET_OUTPUT_RESERVE_RATIO = 0.08;
export const INPUT_BUDGET_MIN_OUTPUT_RESERVE_TOKENS = 4_096;
export const INPUT_BUDGET_MAX_OUTPUT_RESERVE_TOKENS = 65_536;

/** Margin held back from a STATED window — absorbs estimator drift. */
export const INPUT_BUDGET_DECLARED_MARGIN_RATIO = 0.05;
/** Margin held back from a window the provider NAMED in a rejection. */
export const INPUT_BUDGET_MEASURED_MARGIN_RATIO = 0.02;

/** The agent loop switches a run to progressive tool disclosure once the
 *  whole request would fill more than this share of a KNOWN window — below the
 *  guard's own allowance (window − 5 % margin − ≥ 8 % output reserve), so the
 *  gentler cut (tools on demand) runs before the guard has to shed anything. */
export const INPUT_PREFLIGHT_TOOL_GROUPS_RATIO = 0.85;

/** Minimum chars a clipped message keeps. */
const MIN_CLIP_CHARS = 400;

// ── token accounting ───────────────────────────────────────────────────────

/**
 * Estimate the tokens a string costs: ASCII at INPUT_BUDGET_CHARS_PER_TOKEN
 * chars/token, every non-ASCII char at 1 token — so a CJK or emoji prompt is
 * never under-counted. Pure and deterministic.
 */
export function estimateTokens(text: string): number {
  if (!text) return 0;
  let ascii = 0;
  let wide = 0;
  for (let i = 0; i < text.length; i += 1) {
    if (text.charCodeAt(i) < 0x80) ascii += 1;
    else wide += 1;
  }
  return Math.ceil(ascii / INPUT_BUDGET_CHARS_PER_TOKEN + wide);
}

/** An image part is billed by size, not by its URL length: a fixed,
 *  conservative high-detail tile budget. */
const IMAGE_PART_TOKENS = 1_200;

/** Tokens ONE message costs — text parts, image parts and tool-call arguments. */
export function messageTokens(m: any): number {
  if (!m) return 0;
  let total = 4; // role + envelope overhead
  const c = m.content;
  if (typeof c === 'string') {
    total += estimateTokens(c);
  } else if (Array.isArray(c)) {
    for (const part of c) {
      if (typeof part === 'string') { total += estimateTokens(part); continue; }
      if (!part || typeof part !== 'object') continue;
      if (typeof part.text === 'string') total += estimateTokens(part.text);
      else if (part.type === 'image_url' || part.image_url) total += IMAGE_PART_TOKENS;
      else total += estimateTokens(JSON.stringify(part));
    }
  } else if (c != null) {
    total += estimateTokens(JSON.stringify(c));
  }
  if (Array.isArray(m.tool_calls)) {
    for (const tc of m.tool_calls) {
      const args = tc?.function?.arguments;
      total += 8 + (typeof args === 'string' ? estimateTokens(args) : estimateTokens(JSON.stringify(args ?? '')));
      if (typeof tc?.function?.name === 'string') total += estimateTokens(tc.function.name);
    }
  }
  return total;
}

/** Tokens a message array costs. */
export function messagesTokens(messages: ReadonlyArray<any>): number {
  let total = 0;
  for (const m of messages) total += messageTokens(m);
  return total;
}

/** Tokens ONE tool schema costs. */
export function toolTokens(tool: any): number {
  try { return estimateTokens(JSON.stringify(tool)); } catch { return 200; }
}

/** Tokens a tool-schema list costs. */
export function toolsTokens(tools: ReadonlyArray<any> | undefined): number {
  if (!tools || tools.length === 0) return 0;
  let total = 0;
  for (const t of tools) total += toolTokens(t);
  return total;
}

// ── the seat's window ──────────────────────────────────────────────────────

export interface SeatInputWindow {
  tokens: number;
  /** The provider named this window in a rejection (a tighter margin holds). */
  measured: boolean;
  source: 'probed' | 'declared' | 'gateway' | 'vendor' | 'provider_error';
}

const positive = (n: unknown): n is number => typeof n === 'number' && Number.isFinite(n) && n > 0;

/**
 * The window the guard measures against, or undefined when it is not KNOWN.
 * `stated` = ProviderConfig.contextWindowTokens (+ its source); `learned` =
 * learnedContextWindow (a window the provider named in an earlier rejection).
 * The smaller wins. A seat with neither has no window — never a default. Pure.
 */
export function seatInputWindow(
  stated: { contextWindowTokens?: number; contextWindowSource?: 'probed' | 'declared' | 'gateway' | 'vendor' },
  learnedWindowTokens?: number,
): SeatInputWindow | undefined {
  const s = positive(stated.contextWindowTokens) ? Math.floor(stated.contextWindowTokens) : undefined;
  const l = positive(learnedWindowTokens) ? Math.floor(learnedWindowTokens) : undefined;
  if (l !== undefined && (s === undefined || l < s)) return { tokens: l, measured: true, source: 'provider_error' };
  if (s !== undefined) return { tokens: s, measured: false, source: stated.contextWindowSource ?? 'declared' };
  return undefined;
}

export interface ResolvedInputBudget {
  /** The usable INPUT allowance (window − margin − output reserve), tokens. */
  inputTokens: number;
  windowTokens: number;
  outputReserveTokens: number;
}

/** The input allowance for one request on a KNOWN window. Pure. */
export function resolveInputBudget(window: Pick<SeatInputWindow, 'tokens' | 'measured'>): ResolvedInputBudget {
  const windowTokens = Math.max(1, Math.floor(window.tokens));
  const margin = Math.floor(windowTokens * (window.measured ? INPUT_BUDGET_MEASURED_MARGIN_RATIO : INPUT_BUDGET_DECLARED_MARGIN_RATIO));
  const outputReserveTokens = Math.min(
    INPUT_BUDGET_MAX_OUTPUT_RESERVE_TOKENS,
    Math.max(INPUT_BUDGET_MIN_OUTPUT_RESERVE_TOKENS, Math.floor(windowTokens * INPUT_BUDGET_OUTPUT_RESERVE_RATIO)),
  );
  const inputTokens = Math.max(1_000, windowTokens - margin - outputReserveTokens);
  return { inputTokens, windowTokens, outputReserveTokens };
}

// ── tool shed ranking ──────────────────────────────────────────────────────

/** Harness tools appended after the roster — the cheapest to lose. */
const APPENDED_EXTRAS = new Set(['consult_frontier_council', 'finish_run']);

/**
 * Shed rank for ONE tool schema — higher sheds FIRST; -1 = pinned core (shed
 * only as the last resort). Ranked on the INTERNAL name, so a model-facing
 * spelling (tool-scope.ts) ranks as the tool it is.
 */
export function toolShedRank(tool: any): number {
  const emitted = String(tool?.function?.name ?? tool?.name ?? '');
  if (APPENDED_EXTRAS.has(emitted)) return 5;
  const tier = toolTrimTier(internalToolName(emitted));
  return tier === 0 ? -1 : tier; // 4 connector write · 3 connector read · 2 platform action / unknown · 1 platform read
}

// ── the guard ──────────────────────────────────────────────────────────────

export interface InputBudgetResult {
  /** The messages to send — the SAME array reference when nothing was cut. */
  messages: any[];
  /** The tools to send — the SAME reference when nothing was cut; undefined when all had to go. */
  tools: any[] | undefined;
  changed: boolean;
  droppedMessages: number;
  clippedMessages: number;
  toolsShed: number;
  beforeTokens: number;
  afterTokens: number;
  budgetTokens: number;
  /** True when even the essentials still exceed the allowance. */
  overBudget: boolean;
  /** Which cuts ran, in order. Empty when nothing changed. */
  shedReasons: Array<'tools' | 'history' | 'clip' | 'core_tools'>;
}

const isEssentialRole = (role: unknown) => role === 'system' || role === 'developer';
const hasToolCalls = (m: any) => Array.isArray(m?.tool_calls) && m.tool_calls.length > 0;

/** Index of the CURRENT user request — the last user-role message. */
function currentUserIndex(messages: ReadonlyArray<any>): number {
  for (let i = messages.length - 1; i >= 0; i -= 1) if (messages[i]?.role === 'user') return i;
  return -1;
}

/**
 * Bound one outbound request to `budget.inputTokens`. See the module comment
 * for the order of cuts. Pure; never mutates its inputs. Accounting is
 * incremental (each message / schema is measured once), so a multi-megabyte
 * transcript costs a single pass, not one pass per cut.
 */
export function enforceInputBudget(
  messages: ReadonlyArray<any>,
  tools: ReadonlyArray<any> | undefined,
  budget: ResolvedInputBudget,
): InputBudgetResult {
  const budgetTokens = budget.inputTokens;
  const msgTok = new Map<any, number>();
  const toolTok = new Map<any, number>();
  const mt = (m: any) => { let v = msgTok.get(m); if (v === undefined) { v = messageTokens(m); msgTok.set(m, v); } return v; };
  const tt = (t: any) => { let v = toolTok.get(t); if (v === undefined) { v = toolTokens(t); toolTok.set(t, v); } return v; };

  let total = 0;
  for (const m of messages) total += mt(m);
  for (const t of tools ?? []) total += tt(t);
  const beforeTokens = total;
  if (beforeTokens <= budgetTokens) {
    return {
      messages: messages as any[], tools: tools as any[] | undefined, changed: false,
      droppedMessages: 0, clippedMessages: 0, toolsShed: 0,
      beforeTokens, afterTokens: beforeTokens, budgetTokens, overBudget: false, shedReasons: [],
    };
  }

  let working: any[] = messages.slice();
  let workingTools: any[] | undefined = tools ? tools.slice() : undefined;
  let droppedMessages = 0;
  let clippedMessages = 0;
  let toolsShed = 0;
  let coreShed = 0;
  const over = () => total > budgetTokens;

  // ── 1. tool schemas outside the pinned core, cheapest capability first ──
  if (over() && workingTools && workingTools.length) {
    const order = workingTools
      .map((t, i) => ({ t, i, rank: toolShedRank(t) }))
      .filter((e) => e.rank >= 0)
      .sort((a, b) => (b.rank - a.rank) || (b.i - a.i));
    const shed = new Set<any>();
    for (const e of order) {
      if (!over()) break;
      shed.add(e.t);
      total -= tt(e.t);
      toolsShed += 1;
    }
    if (shed.size) workingTools = workingTools.filter((t) => !shed.has(t));
  }

  // ── 2. oldest non-essential history, tool-call pairs atomically ──────────
  {
    const current = working[currentUserIndex(working)];
    const kept: any[] = [];
    // Ids of tool calls whose call turn was dropped — their results go with it.
    const droppedCallIds = new Set<string>();
    for (const m of working) {
      if (!over()) { kept.push(m); continue; }
      if (!m || isEssentialRole(m.role) || m === current) { kept.push(m); continue; }
      if (m.role === 'tool') {
        if (droppedCallIds.has(String(m.tool_call_id))) { total -= mt(m); droppedMessages += 1; }
        else kept.push(m); // its call turn survives — keep the pair whole
        continue;
      }
      if (hasToolCalls(m)) for (const c of m.tool_calls) droppedCallIds.add(String(c?.id));
      total -= mt(m);
      droppedMessages += 1;
    }
    // A result whose call turn was dropped AFTER the result was already kept
    // cannot happen (results follow their call), but results of a dropped
    // call that were kept because the budget was met mid-pair must go too.
    working = kept.filter((m) => {
      if (m?.role === 'tool' && droppedCallIds.has(String(m.tool_call_id))) { total -= mt(m); droppedMessages += 1; return false; }
      return true;
    });
  }

  // ── 3. clip the largest clippable messages head + tail ────────────────────
  if (over()) {
    for (let round = 0; round < 40 && over(); round += 1) {
      const candidates = working
        .map((m, idx) => ({ m, idx }))
        .filter(({ m }) => m && m.role !== 'tool' && !hasToolCalls(m)
          && ((typeof m.content === 'string' && m.content.length > MIN_CLIP_CHARS)
            || (Array.isArray(m.content) && textPartChars(m.content) > MIN_CLIP_CHARS)))
        .sort((a, b) => mt(b.m) - mt(a.m));
      if (!candidates.length) break;
      let took = false;
      for (const { m, idx } of candidates) {
        if (!over()) break;
        const msgTokens = mt(m);
        const overflow = total - budgetTokens;
        // Trim by the overflow, but never more than half of the message per round.
        const capTokens = Math.max(Math.ceil(MIN_CLIP_CHARS / INPUT_BUDGET_CHARS_PER_TOKEN), Math.min(msgTokens - overflow, Math.floor(msgTokens / 2)));
        if (capTokens >= msgTokens) continue;
        const next = clipMessage(m, capTokens * INPUT_BUDGET_CHARS_PER_TOKEN);
        const nextTokens = mt(next);
        if (next === m || nextTokens >= msgTokens) continue; // no measurable gain — avoid a spin
        working[idx] = next;
        total += nextTokens - msgTokens;
        clippedMessages += 1;
        took = true;
      }
      if (!took) break;
    }
  }

  // ── 4. last resort: pinned core schemas, largest first ────────────────────
  if (over() && workingTools && workingTools.length) {
    const byCost = [...workingTools].sort((a, b) => tt(b) - tt(a));
    const shed = new Set<any>();
    for (const t of byCost) {
      if (!over()) break;
      shed.add(t);
      total -= tt(t);
      coreShed += 1;
    }
    if (shed.size) workingTools = workingTools.filter((t) => !shed.has(t));
  }
  // An empty list and `undefined` mean the same thing on the wire.
  if (workingTools && workingTools.length === 0) workingTools = undefined;

  return {
    messages: working,
    tools: toolsShed + coreShed > 0 ? workingTools : (tools as any[] | undefined),
    changed: true,
    droppedMessages,
    clippedMessages,
    toolsShed: toolsShed + coreShed,
    beforeTokens,
    afterTokens: total,
    budgetTokens,
    overBudget: total > budgetTokens,
    shedReasons: [
      ...(toolsShed > 0 ? ['tools' as const] : []),
      ...(droppedMessages > 0 ? ['history' as const] : []),
      ...(clippedMessages > 0 ? ['clip' as const] : []),
      ...(coreShed > 0 ? ['core_tools' as const] : []),
    ],
  };
}

/** Head + tail clip with a marker naming the cut (same convention as compaction.ts). */
export function clipHeadTail(text: string, cap: number): string {
  if (text.length <= cap) return text;
  const kept = Math.max(MIN_CLIP_CHARS, cap);
  const head = Math.max(1, Math.floor(kept * 0.6));
  const tail = Math.max(1, kept - head);
  const clipped = text.length - head - tail;
  return `${text.slice(0, head)}\n…[clipped ${clipped} chars to fit the model input window — re-read a narrower range if you need the rest]…\n${text.slice(text.length - tail)}`;
}

/** Total chars carried by the TEXT parts of a multimodal content array. */
function textPartChars(parts: any[]): number {
  let n = 0;
  for (const p of parts) {
    if (typeof p === 'string') n += p.length;
    else if (p && typeof p === 'object' && typeof p.text === 'string') n += p.text.length;
  }
  return n;
}

/**
 * Clip ONE message to about `cap` content chars, keeping non-text parts (an
 * image stays an image). String content clips head + tail; array content
 * trims its largest TEXT parts first.
 */
function clipMessage(m: any, cap: number): any {
  if (typeof m.content === 'string') return { ...m, content: clipHeadTail(m.content, cap) };
  if (Array.isArray(m.content)) {
    const parts = m.content.slice() as any[];
    let excess = textPartChars(parts) - cap;
    const order = parts
      .map((p, idx) => ({ idx, p, len: typeof p === 'string' ? p.length : typeof p?.text === 'string' ? p.text.length : 0 }))
      .filter((e) => e.len > MIN_CLIP_CHARS)
      .sort((a, b) => b.len - a.len);
    for (const e of order) {
      if (excess <= 0) break;
      const keep = Math.max(MIN_CLIP_CHARS, e.len - excess - 50);
      if (keep >= e.len) continue;
      parts[e.idx] = typeof e.p === 'string' ? clipHeadTail(e.p, keep) : { ...e.p, text: clipHeadTail(e.p.text, keep) };
      excess -= e.len - keep;
    }
    return { ...m, content: parts };
  }
  return m;
}

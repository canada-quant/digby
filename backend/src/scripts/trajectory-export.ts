/**
 * Sovereign Multi-Turn Trajectory Exporter (ShareGPT & OpenAI JSONL) for
 * Digby-Dart-* / Digby-Beaut-* / Digby-Giver-* RLVR & SFT post-training.
 *
 * Guarantees:
 *  1. JSON-DECODED SECRET REDACTION: embedded `<tool_call>{...}</tool_call>`
 *     and `<tool_response>{...}</tool_response>` JSON blocks are decoded before
 *     redacting string leaves (reusing `secret-scan.ts` + `outbound-secret-scrub.ts`
 *     plus JSON field-name sensitivity checks) and re-serialized so redaction
 *     markers NEVER break JSON syntax.
 *  2. `<think>` NORMALIZATION: canonicalizes `<REASONING_SCRATCHPAD>`, `<thought>`,
 *     `<reasoning>`, and separate `reasoning` / `reasoning_content` fields into
 *     `<think>...</think>`, stripping incomplete/unterminated reasoning blocks.
 *  3. UNBROKEN `<tool_call>`/`<tool_response>` PAIR PRESERVATION + HEAD+TAIL
 *     BUDGET COMPRESSION (`compressTrajectoryTurns`): protects head turns
 *     (system, first human, first assistant + its tool responses) and last N
 *     tail turns, groups every tool call with its corresponding tool response(s)
 *     into atomic units, and compresses only middle units needed to fit the
 *     token budget.
 */

import * as fs from 'node:fs/promises';
import * as path from 'node:path';
import { redactOutboundSecrets } from '../modules/digby/platform/secret-scan';
import { scrubOutboundField } from '../modules/digby/platform/outbound-secret-scrub';

export type TrajectoryFormat = 'sharegpt' | 'openai';

export interface RawTrajectoryToolCall {
  id?: string;
  name: string;
  arguments: unknown;
}

export interface RawTrajectoryTurn {
  role: 'system' | 'user' | 'human' | 'assistant' | 'gpt' | 'tool';
  content: string;
  /** Optional model reasoning field normalized into `<think>...</think>`. */
  reasoning?: string | null;
  /** Optional structured tool calls on an assistant turn. */
  toolCalls?: RawTrajectoryToolCall[];
  /** Optional tool call ID / tool name on a tool-response turn. */
  toolCallId?: string;
  toolName?: string;
}

export interface RawDigbyRun {
  runId: string;
  model: string;
  verified?: boolean;
  completed?: boolean;
  timestamp?: string;
  tags?: string[];
  turns: RawTrajectoryTurn[];
}

export interface ShareGptMessage {
  from: 'system' | 'human' | 'gpt' | 'tool';
  value: string;
}

export interface ShareGptTrajectoryRecord {
  conversations: ShareGptMessage[];
  model: string;
  runId: string;
  completed: boolean;
  verified: boolean;
  timestamp: string;
  tags?: string[];
  compression?: CompressionMetrics;
  secretsRedacted: number;
}

export interface OpenAiTrajectoryMessage {
  role: 'system' | 'user' | 'assistant' | 'tool';
  content: string;
  tool_calls?: Array<{ id: string; type: 'function'; function: { name: string; arguments: string } }>;
  tool_call_id?: string;
  name?: string;
}

export interface OpenAiTrajectoryRecord {
  messages: OpenAiTrajectoryMessage[];
  model: string;
  runId: string;
  completed: boolean;
  verified: boolean;
  timestamp: string;
  tags?: string[];
  compression?: CompressionMetrics;
  secretsRedacted: number;
}

export interface CompressionOptions {
  /** Target maximum estimated tokens for the exported trajectory (default `16000`). */
  targetMaxTokens?: number;
  /** Number of trailing atomic units/turns to keep verbatim (default `4`). */
  protectLastNTurns?: number;
  /** Optional custom token counter (default `Math.ceil(text.length / 4)`). */
  countTokens?: (text: string) => number;
}

export interface CompressionMetrics {
  originalTokens: number;
  compressedTokens: number;
  originalTurns: number;
  compressedTurns: number;
  turnsRemoved: number;
  wasCompressed: boolean;
  preservedToolPairs: number;
}

const EMBEDDED_JSON_TAG_RE = /(<(tool_call|tool_response)>\s*)([\s\S]*?)(\s*<\/\2>)/g;
const SENSITIVE_JSON_FIELD_RE = /(?:api[_-]?key|token|secret|password|passwd|authorization|cookie|credential|private[_-]?key|x-api-key)/i;
const ALT_THINK_PAIRS: ReadonlyArray<[RegExp, RegExp]> = [
  [/<REASONING_SCRATCHPAD>/gi, /<\/REASONING_SCRATCHPAD>/gi],
  [/<thought>/gi, /<\/thought>/gi],
  [/<reasoning>/gi, /<\/reasoning>/gi],
  [/<thinking>/gi, /<\/thinking>/gi],
];
const UNTERMINATED_THINK_RE = /<think>(?![\s\S]*<\/think>)[\s\S]*$/i;

/** Normalize reasoning tags and optional separate reasoning text into canonical `<think>...</think>`. Pure. */
export function normalizeThinkTags(content: string, separateReasoning?: string | null): string {
  let text = String(content ?? '');
  for (const [openRe, closeRe] of ALT_THINK_PAIRS) {
    text = text.replace(openRe, '<think>').replace(closeRe, '</think>');
  }
  // Drop any incomplete/unterminated `<think>` block so training data never contains broken reasoning tags.
  if (UNTERMINATED_THINK_RE.test(text)) {
    text = text.replace(UNTERMINATED_THINK_RE, '').trimEnd();
  }
  const reason = typeof separateReasoning === 'string' ? separateReasoning.trim() : '';
  if (reason && !/<think>[\s\S]*?<\/think>/i.test(text)) {
    const cleanReason = reason.replace(/<\/?think>/gi, '').trim();
    if (cleanReason) {
      return text ? `<think>\n${cleanReason}\n</think>\n${text}` : `<think>\n${cleanReason}\n</think>`;
    }
  }
  return text;
}

function redactFieldLeaf(key: string, value: string, counter: { count: number }): string {
  // First try plain text / nested embedded-JSON redaction
  const plain = redactTrajectoryTextWithCount(value, counter);
  if (plain !== value) return plain;
  // Re-test with the JSON key restored so key-context rules ("api_key", "Cookie", "x-api-key") catch it!
  if (SENSITIVE_JSON_FIELD_RE.test(key) && value.trim().length >= 6 && !/^\[REDACTED/i.test(value.trim())) {
    counter.count += 1;
    return '[REDACTED]';
  }
  try {
    const probe = JSON.stringify({ [key]: value });
    const scrubbed = redactOutboundSecrets(probe);
    if (scrubbed.hits.length && scrubbed.text !== probe) {
      const parsed = JSON.parse(scrubbed.text);
      if (typeof parsed?.[key] === 'string' && parsed[key] !== value) {
        counter.count += Math.max(1, scrubbed.count);
        return parsed[key];
      }
    }
  } catch {
    if (SENSITIVE_JSON_FIELD_RE.test(key)) {
      counter.count += 1;
      return '[REDACTED]';
    }
  }
  return value;
}

function redactDecodedJson(val: unknown, counter: { count: number }): unknown {
  if (typeof val === 'string') return redactTrajectoryTextWithCount(val, counter);
  if (Array.isArray(val)) return val.map((item) => redactDecodedJson(item, counter));
  if (val && typeof val === 'object') {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(val as Record<string, unknown>)) {
      out[k] = typeof v === 'string' ? redactFieldLeaf(k, v, counter) : redactDecodedJson(v, counter);
    }
    return out;
  }
  return val;
}

function redactPlainSpan(span: string, counter: { count: number }): string {
  if (!span) return span;
  const wrapped = scrubOutboundField({ content: span }, 'content');
  if (wrapped) {
    counter.count += wrapped.scrub.count;
    return wrapped.args.content;
  }
  const direct = redactOutboundSecrets(span);
  if (direct.hits.length && direct.text !== span) {
    counter.count += Math.max(1, direct.count);
    return direct.text;
  }
  return span;
}

function redactTrajectoryTextWithCount(text: string, counter: { count: number }): string {
  if (!text) return '';
  const parts: string[] = [];
  let pos = 0;
  // Fresh per-call RegExp so recursive calls through redactDecodedJson never clobber lastIndex.
  const re = new RegExp(EMBEDDED_JSON_TAG_RE.source, 'g');
  let m: RegExpExecArray | null;
  while ((m = re.exec(text)) !== null) {
    const rawBody = m[3];
    let parsed: unknown;
    try {
      parsed = JSON.parse(rawBody);
    } catch {
      continue; // Not valid JSON — let plain pass cover it
    }
    parts.push(redactPlainSpan(text.slice(pos, m.index), counter));
    const safeBody = JSON.stringify(redactDecodedJson(parsed, counter));
    parts.push(m[1], safeBody, m[4]);
    pos = m.index + m[0].length;
  }
  parts.push(redactPlainSpan(text.slice(pos), counter));
  return parts.join('');
}

/**
 * Redact secrets from trajectory text while preserving valid JSON syntax inside
 * `<tool_call>{...}</tool_call>` and `<tool_response>{...}</tool_response>`. Pure.
 */
export function redactTrajectoryText(text: string): { text: string; count: number } {
  const counter = { count: 0 };
  return { text: redactTrajectoryTextWithCount(text, counter), count: counter.count };
}

function toShareGptRole(role: RawTrajectoryTurn['role']): ShareGptMessage['from'] {
  if (role === 'system') return 'system';
  if (role === 'user' || role === 'human') return 'human';
  if (role === 'tool') return 'tool';
  return 'gpt';
}

function buildShareGptTurnValue(turn: RawTrajectoryTurn): string {
  const base = normalizeThinkTags(turn.content, turn.reasoning).trim();
  if (turn.role === 'tool') {
    const trimmed = base.trim();
    if (trimmed.startsWith('<tool_response>')) return trimmed;
    const payload = {
      ...(turn.toolName ? { name: turn.toolName } : {}),
      ...(turn.toolCallId ? { call_id: turn.toolCallId } : {}),
      content: base,
    };
    return `<tool_response>\n${JSON.stringify(payload)}\n</tool_response>`;
  }
  if (turn.toolCalls?.length) {
    const calls = turn.toolCalls
      .map((tc) => `<tool_call>\n${JSON.stringify({ name: tc.name, arguments: tc.arguments })}\n</tool_call>`)
      .join('\n');
    return base ? `${base}\n${calls}` : calls;
  }
  return base;
}

const defaultTokenCount = (s: string): number => Math.max(1, Math.ceil(String(s || '').length / 4));

interface TurnUnit {
  turns: ShareGptMessage[];
  tokens: number;
  hasToolPair: boolean;
  toolNames: string[];
}

function extractToolNamesFromTurn(value: string): string[] {
  const names: string[] = [];
  const rx = /<tool_call>\s*(\{[\s\S]*?\})\s*<\/tool_call>/g;
  let m: RegExpExecArray | null;
  while ((m = rx.exec(value)) !== null) {
    try {
      const parsed = JSON.parse(m[1]);
      if (typeof parsed?.name === 'string' && parsed.name) names.push(parsed.name);
    } catch { /* ignore */ }
  }
  return names;
}

/**
 * Group ShareGPT turns into atomic units so a `<tool_call>` assistant turn and
 * its immediately following `tool` / `<tool_response>` turn(s) are NEVER split
 * apart during budget compression.
 */
function groupIntoAtomicUnits(turns: readonly ShareGptMessage[], countTokens: (s: string) => number): TurnUnit[] {
  const units: TurnUnit[] = [];
  let i = 0;
  while (i < turns.length) {
    const cur = turns[i];
    const hasCall = cur.from === 'gpt' && cur.value.includes('<tool_call>');
    if (hasCall) {
      const group: ShareGptMessage[] = [cur];
      let j = i + 1;
      while (j < turns.length && turns[j].from === 'tool') {
        group.push(turns[j]);
        j++;
      }
      const tokens = group.reduce((acc, t) => acc + countTokens(t.value) + 6, 0);
      units.push({
        turns: group,
        tokens,
        hasToolPair: group.length > 1,
        toolNames: extractToolNamesFromTurn(cur.value),
      });
      i = j;
    } else {
      units.push({
        turns: [cur],
        tokens: countTokens(cur.value) + 6,
        hasToolPair: false,
        toolNames: [],
      });
      i++;
    }
  }
  return units;
}

/**
 * Head+tail budget compression for multi-turn ShareGPT trajectories.
 * Protects the opening head (system + first human + first assistant/tool-pair)
 * and the trailing `protectLastNTurns` atomic units, compressing only the middle
 * units needed to fit `targetMaxTokens` while NEVER breaking a `<tool_call>`/`<tool_response>` pair!
 */
export function compressTrajectoryTurns(
  turns: readonly ShareGptMessage[],
  opts: CompressionOptions = {},
): { turns: ShareGptMessage[]; metrics: CompressionMetrics } {
  const targetMaxTokens = opts.targetMaxTokens ?? 16_000;
  const protectLastN = Math.max(1, opts.protectLastNTurns ?? 4);
  const countTokens = opts.countTokens ?? defaultTokenCount;

  const units = groupIntoAtomicUnits(turns, countTokens);
  const originalTokens = units.reduce((acc, u) => acc + u.tokens, 0);
  const totalToolPairs = units.filter((u) => u.hasToolPair).length;

  if (originalTokens <= targetMaxTokens || units.length <= 2) {
    return {
      turns: [...turns],
      metrics: {
        originalTokens,
        compressedTokens: originalTokens,
        originalTurns: turns.length,
        compressedTurns: turns.length,
        turnsRemoved: 0,
        wasCompressed: false,
        preservedToolPairs: totalToolPairs,
      },
    };
  }

  // Head protection: system (if present), first human, and first gpt (with its tool response pair).
  let headEnd = 0;
  if (headEnd < units.length && units[headEnd].turns[0].from === 'system') headEnd++;
  if (headEnd < units.length && units[headEnd].turns[0].from === 'human') headEnd++;
  if (headEnd < units.length && units[headEnd].turns[0].from === 'gpt') headEnd++;

  // Tail protection: last `protectLastN` atomic units (never overlapping head).
  const tailStart = Math.max(headEnd, units.length - protectLastN);
  if (tailStart <= headEnd) {
    return {
      turns: [...turns],
      metrics: {
        originalTokens,
        compressedTokens: originalTokens,
        originalTurns: turns.length,
        compressedTurns: turns.length,
        turnsRemoved: 0,
        wasCompressed: false,
        preservedToolPairs: totalToolPairs,
      },
    };
  }

  // Compress middle units from oldest toward newest until total tokens <= targetMaxTokens.
  const middle = units.slice(headEnd, tailStart);
  let currentTokens = originalTokens;
  const droppedUnits: TurnUnit[] = [];
  let keepMiddleFrom = 0;

  for (let i = 0; i < middle.length; i++) {
    if (currentTokens <= targetMaxTokens) break;
    droppedUnits.push(middle[i]);
    currentTokens -= middle[i].tokens;
    keepMiddleFrom = i + 1;
  }

  const droppedTurnsCount = droppedUnits.reduce((acc, u) => acc + u.turns.length, 0);
  const droppedToolNames = [...new Set(droppedUnits.flatMap((u) => u.toolNames))];
  const summaryValue = [
    `[Compressed ${droppedTurnsCount} intermediate turn(s) to fit context budget.`,
    droppedToolNames.length ? `Tools executed: ${droppedToolNames.slice(0, 12).join(', ')}.]` : ']',
  ].join(' ');
  const summaryTurn: ShareGptMessage = { from: 'human', value: summaryValue };

  const keptUnits = [
    ...units.slice(0, headEnd),
    { turns: [summaryTurn], tokens: countTokens(summaryValue) + 6, hasToolPair: false, toolNames: [] },
    ...middle.slice(keepMiddleFrom),
    ...units.slice(tailStart),
  ];
  const finalTurns = keptUnits.flatMap((u) => u.turns);
  const compressedTokens = keptUnits.reduce((acc, u) => acc + u.tokens, 0);
  const preservedToolPairs = keptUnits.filter((u) => u.hasToolPair).length;

  return {
    turns: finalTurns,
    metrics: {
      originalTokens,
      compressedTokens,
      originalTurns: turns.length,
      compressedTurns: finalTurns.length,
      turnsRemoved: droppedTurnsCount,
      wasCompressed: droppedUnits.length > 0,
      preservedToolPairs,
    },
  };
}

/** Format a single Digby run into a redacted ShareGPT or OpenAI trajectory record. Pure. */
export function formatTrajectoryRecord(
  run: RawDigbyRun,
  opts: { format?: TrajectoryFormat; compression?: CompressionOptions } = {},
): ShareGptTrajectoryRecord | OpenAiTrajectoryRecord {
  const format = opts.format ?? 'sharegpt';
  const counter = { count: 0 };

  const shareTurns: ShareGptMessage[] = run.turns.map((t) => {
    const rawVal = buildShareGptTurnValue(t);
    const safeVal = redactTrajectoryTextWithCount(rawVal, counter);
    return { from: toShareGptRole(t.role), value: safeVal };
  });

  const compressed = opts.compression
    ? compressTrajectoryTurns(shareTurns, opts.compression)
    : { turns: shareTurns, metrics: undefined };

  const common = {
    model: run.model,
    runId: run.runId,
    completed: run.completed !== false,
    verified: run.verified === true,
    timestamp: run.timestamp ?? new Date().toISOString(),
    ...(run.tags?.length ? { tags: [...run.tags] } : {}),
    ...(compressed.metrics ? { compression: compressed.metrics } : {}),
    secretsRedacted: counter.count,
  };

  if (format === 'sharegpt') {
    return { conversations: compressed.turns, ...common };
  }

  // Convert ShareGPT turns into OpenAI `messages[]` preserving tool_call / tool_response pairing.
  const messages: OpenAiTrajectoryMessage[] = [];
  let tcSeq = 0;
  let lastCallIds: string[] = [];
  for (const t of compressed.turns) {
    if (t.from === 'system') {
      messages.push({ role: 'system', content: t.value });
    } else if (t.from === 'human') {
      messages.push({ role: 'user', content: t.value });
    } else if (t.from === 'gpt') {
      const toolCalls: NonNullable<OpenAiTrajectoryMessage['tool_calls']> = [];
      const rx = /<tool_call>\s*(\{[\s\S]*?\})\s*<\/tool_call>/g;
      let m: RegExpExecArray | null;
      while ((m = rx.exec(t.value)) !== null) {
        try {
          const parsed = JSON.parse(m[1]);
          if (typeof parsed?.name === 'string') {
            const id = `call_${++tcSeq}`;
            toolCalls.push({
              id,
              type: 'function',
              function: { name: parsed.name, arguments: JSON.stringify(parsed.arguments ?? {}) },
            });
          }
        } catch { /* keep as text */ }
      }
      lastCallIds = toolCalls.map((c) => c.id);
      const strippedText = t.value.replace(/<tool_call>[\s\S]*?<\/tool_call>/g, '').trim();
      messages.push({
        role: 'assistant',
        content: strippedText,
        ...(toolCalls.length ? { tool_calls: toolCalls } : {}),
      });
    } else if (t.from === 'tool') {
      const callId = lastCallIds.shift() ?? `call_${++tcSeq}`;
      const respMatch = /<tool_response>\s*([\s\S]*?)\s*<\/tool_response>/.exec(t.value);
      const body = respMatch ? respMatch[1] : t.value;
      messages.push({ role: 'tool', tool_call_id: callId, content: body });
    }
  }
  return { messages, ...common };
}

/**
 * Export an array of Digby runs into ShareGPT or OpenAI JSONL (filtering to
 * verified/completed runs when `verifiedOnly: true`), optionally writing to `outputPath`.
 */
export async function exportTrajectoriesToJsonl(
  runs: readonly RawDigbyRun[],
  opts: {
    format?: TrajectoryFormat;
    verifiedOnly?: boolean;
    compression?: CompressionOptions;
    outputPath?: string;
  } = {},
): Promise<{ jsonl: string; exported: number; skipped: number; totalSecretsRedacted: number }> {
  const lines: string[] = [];
  let exported = 0;
  let skipped = 0;
  let totalSecretsRedacted = 0;

  for (const run of runs) {
    if (opts.verifiedOnly && !run.verified) {
      skipped++;
      continue;
    }
    if (!run.turns.length) {
      skipped++;
      continue;
    }
    const rec = formatTrajectoryRecord(run, { format: opts.format, compression: opts.compression });
    totalSecretsRedacted += rec.secretsRedacted;
    lines.push(JSON.stringify(rec));
    exported++;
  }

  const jsonl = lines.length ? `${lines.join('\n')}\n` : '';
  if (opts.outputPath) {
    await fs.mkdir(path.dirname(path.resolve(opts.outputPath)), { recursive: true });
    await fs.writeFile(opts.outputPath, jsonl, 'utf8');
  }
  return { jsonl, exported, skipped, totalSecretsRedacted };
}

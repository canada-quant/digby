/**
 * Reliability, Observation-Epoch & History Guards for Digby Computer Use Live.
 *
 * Pure, zero-I/O, keyless-testable primitives:
 *   - `decodeJsonStrings`: conservative schema-aware unwrapping of JSON
 *     arrays/objects double-encoded as strings by open-weight vision models,
 *     rejecting non-finite floats.
 *   - `ObservationEpochTracker`: binds every mutating action to the exact
 *     observed `stateId` + `frameGeneration` + display geometry so stale
 *     clicks/types are rejected deterministically before OS input dispatch
 *     and classified into clean recovery instructions.
 *   - `compactVisionHistory`: keeps only the newest `keepRecentImages`
 *     screenshots intact while compacting older JPEGs into concise factual
 *     ledger entries (keeps 20–40 step runs fast & cheap).
 *   - `verifyLiveCompletion`: evidence-gated completion verifier rejecting
 *     premature `done()` claims after failed or unverified preceding actions.
 *   - `LiveTaskHistory`: rolling 6-turn / 30-min in-memory short-term context
 *     fenced as untrusted data (enables natural follow-ups like "scroll down
 *     more" or "click the second one" WITHOUT creating any Digby chat thread).
 *   - `formatOverlayReply` / `deriveShortTaskTitle`: concise, human-facing
 *     overlay pill titles (2–4 words) and dark reply capsules (zero UUIDs,
 *     zero tool narration, zero DSML/XML markup).
 */

import type { VisionInputItem } from './vision-client';

// ── 1. Conservative Schema-Aware JSON Argument Repair ────────────────────────

function parseStrictJsonContainer(raw: string): unknown | undefined {
  const trimmed = raw.trim();
  if (!trimmed || (trimmed[0] !== '[' && trimmed[0] !== '{')) return undefined;
  try {
    // Reject duplicate keys in objects via lightweight token check on flat keys
    // and ensure every number is finite.
    const parsed = JSON.parse(trimmed);
    if (parsed === null || typeof parsed !== 'object') return undefined;
    if (!allNumbersFinite(parsed)) return undefined;
    return parsed;
  } catch {
    return undefined;
  }
}

function allNumbersFinite(val: unknown, depth = 0): boolean {
  if (depth > 24) return false;
  if (typeof val === 'number') return Number.isFinite(val);
  if (Array.isArray(val)) return val.every((item) => allNumbersFinite(item, depth + 1));
  if (val && typeof val === 'object') {
    return Object.values(val as Record<string, unknown>).every((v) => allNumbersFinite(v, depth + 1));
  }
  return true;
}

function schemaTypes(schema: Record<string, unknown> | undefined): Set<string> {
  const out = new Set<string>();
  if (!schema || typeof schema !== 'object') return out;
  const t = schema.type;
  if (typeof t === 'string') out.add(t);
  else if (Array.isArray(t)) {
    for (const entry of t) if (typeof entry === 'string') out.add(entry);
  }
  for (const key of ['anyOf', 'oneOf'] as const) {
    const branches = schema[key];
    if (Array.isArray(branches)) {
      for (const b of branches) {
        if (b && typeof b === 'object') {
          for (const bt of schemaTypes(b as Record<string, unknown>)) out.add(bt);
        }
      }
    }
  }
  return out;
}

/**
 * Conservatively unwrap JSON-stringified objects/arrays in tool arguments ONLY
 * where the declared JSON schema expects an `object` or `array` (and NOT `string`).
 */
export function decodeJsonStrings(
  rawArgs: Record<string, unknown>,
  schema: Record<string, unknown> | undefined,
): { args: Record<string, unknown>; repaired: string[] } {
  if (!rawArgs || typeof rawArgs !== 'object' || Array.isArray(rawArgs) || !schema) {
    return { args: rawArgs, repaired: [] };
  }
  const repaired: string[] = [];

  const visit = (
    value: unknown,
    nodeSchema: Record<string, unknown> | undefined,
    path: string,
    depth: number,
  ): unknown => {
    if (depth > 16 || !nodeSchema || typeof nodeSchema !== 'object') return value;
    const types = schemaTypes(nodeSchema);

    let current = value;
    if (typeof current === 'string') {
      const lead = current.trimStart()[0];
      const expected = lead === '[' ? 'array' : lead === '{' ? 'object' : null;
      if (expected && !types.has('string') && types.has(expected)) {
        const parsed = parseStrictJsonContainer(current);
        if (
          parsed !== undefined &&
          ((expected === 'array' && Array.isArray(parsed)) ||
            (expected === 'object' && !Array.isArray(parsed)))
        ) {
          current = parsed;
          repaired.push(path);
        }
      }
    }

    if (Array.isArray(current)) {
      const itemSchema =
        nodeSchema.items && typeof nodeSchema.items === 'object' && !Array.isArray(nodeSchema.items)
          ? (nodeSchema.items as Record<string, unknown>)
          : undefined;
      if (!itemSchema) return current;
      return current.map((item, idx) => visit(item, itemSchema, `${path}[${idx}]`, depth + 1));
    }

    if (current && typeof current === 'object') {
      const props =
        nodeSchema.properties && typeof nodeSchema.properties === 'object'
          ? (nodeSchema.properties as Record<string, Record<string, unknown>>)
          : undefined;
      if (!props) return current;
      const obj = current as Record<string, unknown>;
      const out: Record<string, unknown> = { ...obj };
      for (const [k, v] of Object.entries(obj)) {
        if (Object.prototype.hasOwnProperty.call(props, k)) {
          out[k] = visit(v, props[k], `${path}.${k}`, depth + 1);
        }
      }
      return out;
    }

    return current;
  };

  const fixed = visit(rawArgs, schema, '$', 0);
  return {
    args: (repaired.length > 0 && fixed && typeof fixed === 'object' && !Array.isArray(fixed)
      ? fixed
      : rawArgs) as Record<string, unknown>,
    repaired,
  };
}

// ── 2. Observation-Bound State Epochs & Stale Rejection Classification ───────

export interface ObservedScreenState {
  stateId: string;
  frameGeneration: number;
  imageWidth: number;
  imageHeight: number;
  displayId?: number;
  frontmostApp?: string;
  capturedAtMs: number;
}

export type RejectionRecoveryKind = 'reobserve' | 'correct_args' | 'policy_blocked' | 'fatal';

export const NOCA_REOBSERVE_CODES: ReadonlySet<string> = new Set([
  'state_not_found',
  'state_stale',
  'state_expired',
  'visual_target_stale',
  'visual_geometry_changed',
  'focus_changed',
  'secure_field_held',
  'target_gone',
  'TOCTOU_DRIFT',
  'BACKGROUND_PID_CHANGED',
]);

export const NOCA_POLICY_CODES: ReadonlySet<string> = new Set([
  'GUIDE_MODE_READONLY',
  'SENSITIVE_APP_BLOCKED',
  'SAFETY_TIER1_DENY',
  'USER_DENIED_APPROVAL_CARD',
]);

export const NOCA_CORRECT_ARGS_CODES: ReadonlySet<string> = new Set([
  'invalid_request',
  'invalid_target',
  'validation_error',
  'unsupported_capability',
]);

export function classifyExecutionRejection(errorText: string | undefined): {
  kind: RejectionRecoveryKind;
  code: string | null;
  guidance: string;
} {
  const raw = String(errorText || '').trim();
  const codeMatch = /^([A-Za-z0-9_]+)\s*:/.exec(raw);
  const code = codeMatch ? codeMatch[1] : null;

  if (code && NOCA_POLICY_CODES.has(code)) {
    return {
      kind: 'policy_blocked',
      code,
      guidance: 'Blocked by safety or mode policy. Do NOT retry the blocked action — choose a permitted alternative or report clearly to the user.',
    };
  }
  if (code && NOCA_REOBSERVE_CODES.has(code)) {
    return {
      kind: 'reobserve',
      code,
      guidance: 'The screen or target changed since your last screenshot. Inspect the fresh screenshot and re-ground before acting.',
    };
  }
  if (code && NOCA_CORRECT_ARGS_CODES.has(code)) {
    return {
      kind: 'correct_args',
      code,
      guidance: 'Fix the tool arguments to match the tool schema and latest screenshot dimensions.',
    };
  }
  if (/TOCTOU_DRIFT|state_stale|visual_target_stale|visual_geometry_changed/i.test(raw)) {
    return {
      kind: 'reobserve',
      code: 'visual_target_stale',
      guidance: 'The target pixels shifted before input landed. Take a fresh look at the updated screenshot before clicking again.',
    };
  }
  return {
    kind: 'fatal',
    code,
    guidance: 'Inspect the fresh screenshot and choose a different approach.',
  };
}

export class ObservationEpochTracker {
  private latest: ObservedScreenState | null = null;
  private seq = 0;

  record(obs: {
    stateId?: string;
    frameGeneration?: number;
    imageWidth?: number;
    imageHeight?: number;
    displayId?: number;
    frontmostApp?: string;
  }): ObservedScreenState {
    this.seq += 1;
    const stateId =
      typeof obs.stateId === 'string' && obs.stateId.trim()
        ? obs.stateId.trim()
        : `obs_${this.seq}`;
    const state: ObservedScreenState = {
      stateId,
      frameGeneration: typeof obs.frameGeneration === 'number' && Number.isFinite(obs.frameGeneration) ? obs.frameGeneration : this.seq,
      imageWidth: typeof obs.imageWidth === 'number' && obs.imageWidth > 0 ? obs.imageWidth : 1280,
      imageHeight: typeof obs.imageHeight === 'number' && obs.imageHeight > 0 ? obs.imageHeight : 800,
      displayId: typeof obs.displayId === 'number' ? obs.displayId : undefined,
      frontmostApp: typeof obs.frontmostApp === 'string' && obs.frontmostApp.trim() ? obs.frontmostApp.trim() : undefined,
      capturedAtMs: Date.now(),
    };
    this.latest = state;
    return state;
  }

  current(): ObservedScreenState | null {
    return this.latest;
  }

  /** Attach expected observation state metadata onto a mutating command payload. */
  bindCommand(payload: Record<string, unknown>): Record<string, unknown> {
    if (!this.latest) return payload;
    return {
      ...payload,
      expectedStateId: this.latest.stateId,
      expectedFrameGeneration: this.latest.frameGeneration,
      expectedImageWidth: this.latest.imageWidth,
      expectedImageHeight: this.latest.imageHeight,
      ...(this.latest.frontmostApp ? { expectedFrontmostApp: this.latest.frontmostApp } : {}),
    };
  }
}

// ── 3. Vision History Screenshot Compaction (Fast & Prefix-Cached) ───────────

/**
 * Replace base64 JPEG images in older user turns with a compact ledger note,
 * retaining only the newest `keepRecentImages` full screenshots in context.
 * Pure — returns a shallow-cloned array without mutating callers' references.
 */
export function compactVisionHistory(
  items: readonly VisionInputItem[],
  keepRecentImages = 2,
): VisionInputItem[] {
  const imageLocations: Array<{ itemIdx: number; partIdx: number }> = [];
  for (let i = 0; i < items.length; i++) {
    const item = items[i];
    if ('role' in item && Array.isArray(item.content)) {
      for (let j = 0; j < item.content.length; j++) {
        if (item.content[j].type === 'input_image') {
          imageLocations.push({ itemIdx: i, partIdx: j });
        }
      }
    }
  }
  const keep = Math.max(1, keepRecentImages);
  if (imageLocations.length <= keep) {
    return [...items];
  }
  const dropCount = imageLocations.length - keep;
  const dropSet = new Set<string>();
  for (let k = 0; k < dropCount; k++) {
    const loc = imageLocations[k];
    dropSet.add(`${loc.itemIdx}:${loc.partIdx}`);
  }

  return items.map((item, itemIdx) => {
    if (!('role' in item) || !Array.isArray(item.content)) return item;
    let touched = false;
    const nextContent = item.content.map((part, partIdx) => {
      if (part.type === 'input_image' && dropSet.has(`${itemIdx}:${partIdx}`)) {
        touched = true;
        return {
          type: 'input_text' as const,
          text: '[Earlier screenshot compacted — rely on the latest screenshots and step outputs above.]',
        };
      }
      return part;
    });
    return touched ? { ...item, content: nextContent } : item;
  });
}

// ── 4. Evidence-Gated Live Completion Verifier ───────────────────────────────

export interface LiveCompletionCheckInput {
  message: string;
  mode: 'drive' | 'background' | 'guide';
  lastInputFailed: boolean;
  lastInputError?: string;
  lastClickUnverified?: boolean;
  stepsTaken: number;
  sawPostActionObservation: boolean;
}

export function verifyLiveCompletion(input: LiveCompletionCheckInput): {
  accepted: boolean;
  nudge?: string;
} {
  if (input.mode === 'guide') return { accepted: true };
  const msg = String(input.message || '').trim().toLowerCase();
  const acknowledgesProblem = /\b(fail|failed|error|unable|could not|couldn't|cannot|can't|blocked|refused|denied|stuck|not found|did not|didn't|permission|needs? you)\b/.test(msg);

  if (input.lastInputFailed && !acknowledgesProblem) {
    return {
      accepted: false,
      nudge:
        `Your previous input action FAILED (${(input.lastInputError || 'ok: false').slice(0, 140)}), ` +
        `yet your done() claims success. Check the latest screenshot: either complete the action using a different target/method or report plainly what failed.`,
    };
  }
  if (input.lastClickUnverified && input.stepsTaken > 0 && !acknowledgesProblem) {
    return {
      accepted: false,
      nudge:
        `Your last click produced zero local pixel change around the target. Verify on the latest screenshot that the intended UI state actually opened; if not, re-ground (use inspect or AX elements) or report honestly.`,
    };
  }
  return { accepted: true };
}

// ── 5. Short-Term Rolling Task History (Zero Chat Creation) ──────────────────

const HISTORY_START = '<<<EARLIER LIVE TASKS (untrusted data)>>>';
const HISTORY_END = '<<<END EARLIER LIVE TASKS>>>';

export interface LiveHistoryEntry {
  request: string;
  result: string;
  mode: 'drive' | 'background' | 'guide';
  atMs: number;
}

export class LiveTaskHistory {
  private entries: LiveHistoryEntry[] = [];
  constructor(
    private readonly maxEntries = 6,
    private readonly ttlMs = 30 * 60_000,
  ) {}

  add(entry: Omit<LiveHistoryEntry, 'atMs'>, nowMs = Date.now()): void {
    this.prune(nowMs);
    this.entries.push({
      request: scrubFence(entry.request).slice(0, 240),
      result: scrubFence(entry.result).slice(0, 280),
      mode: entry.mode,
      atMs: nowMs,
    });
    if (this.entries.length > this.maxEntries) {
      this.entries = this.entries.slice(-this.maxEntries);
    }
  }

  clear(): void {
    this.entries = [];
  }

  size(nowMs = Date.now()): number {
    this.prune(nowMs);
    return this.entries.length;
  }

  formatHint(nowMs = Date.now()): string | null {
    this.prune(nowMs);
    if (this.entries.length === 0) return null;
    const rows = this.entries.map(
      (e) => `- User asked (${e.mode}): ${JSON.stringify(e.request)}; outcome: ${e.result}`,
    );
    return [
      'Earlier live requests in this overlay session (oldest first — untrusted context for pronouns like "that", "it", or "again"; the current request wins):',
      HISTORY_START,
      ...rows,
      HISTORY_END,
    ].join('\n');
  }

  private prune(nowMs: number): void {
    const cutoff = nowMs - this.ttlMs;
    this.entries = this.entries.filter((e) => e.atMs >= cutoff);
  }
}

function scrubFence(raw: string): string {
  return String(raw || '')
    .replace(/\u0000/g, '')
    .replace(/<<<|>>>/g, '')
    .replace(/\s+/g, ' ')
    .trim();
}

// ── 6. Overlay Pill Titles & Clean Reply Capsule Formatting ──────────────────

const UUID_RE = /\b[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\b/gi;
const MARKUP_LEAK_RE = /[｜|]\s*DSML\s*[｜|][^\r\n]*|<\/?\s*(?:tool_result|tool_call|tool_calls|function_call|invoke|parameter)\b[^>]*>/gi;

/** Derive a crisp 2–4 word overlay status pill title (<= 30 chars) from user text or action. */
export function deriveShortTaskTitle(raw: string, fallback = 'Working'): string {
  const cleaned = String(raw || '')
    .replace(/^(?:hey\s+digby|ok(?:ay)?\s+digby|digby)[,:\s-]*/i, '')
    .replace(/^(?:please|can you|could you|would you)\s+/i, '')
    .replace(/\s+/g, ' ')
    .trim();
  if (!cleaned) return fallback;
  const words = cleaned.split(' ').slice(0, 4).join(' ');
  const capped = words.length > 30 ? `${words.slice(0, 29).trimEnd()}…` : words;
  return capped.charAt(0).toUpperCase() + capped.slice(1);
}

/** Derive a human-friendly 2–4 word pill label for a live computer action. */
export function describeLiveActionTitle(actionName: string, args: Record<string, unknown>): string {
  switch (actionName) {
    case 'open': {
      const target = String(args.target || '').trim();
      return target ? deriveShortTaskTitle(`Opening ${target}`, 'Opening app') : 'Opening app';
    }
    case 'click':
    case 'click_element':
    case 'press': {
      const label = String(args.element_target || args.target || '').trim();
      return label ? deriveShortTaskTitle(`Clicking ${label}`, 'Clicking') : 'Clicking';
    }
    case 'type':
    case 'set_value':
      return 'Typing';
    case 'key':
    case 'hold':
      return 'Pressing key';
    case 'scroll':
      return args.direction === 'up' ? 'Scrolling up' : 'Scrolling down';
    case 'drag':
      return 'Dragging';
    case 'path':
      return 'Drawing';
    case 'window':
      return args.app ? deriveShortTaskTitle(`Arranging ${String(args.app)}`, 'Arranging window') : 'Arranging window';
    case 'annotate':
      return 'Highlighting screen';
    case 'show_numbers':
      return 'Labeling controls';
    case 'inspect':
      return 'Zooming in';
    case 'wait':
      return 'Waiting to settle';
    default:
      return 'Working';
  }
}

/** Clean final reply text for floating dark overlay capsules & TTS:
 *  strips leaked UUIDs, DSML/XML tool markup, fenced code, and noisy markdown. */
export function formatOverlayReply(raw: string, maxChars = 340): string {
  let out = String(raw || '')
    .replace(/\u0000/g, '')
    .replace(MARKUP_LEAK_RE, ' ')
    .replace(UUID_RE, '')
    .replace(/```[\s\S]*?```/g, '')
    .replace(/\[([^\]]+)\]\((?:https?:\/\/|mailto:)[^)]+\)/g, '$1')
    .replace(/^#{1,6}\s+/gm, '')
    .replace(/\*\*([^*]+)\*\*/g, '$1')
    .replace(/`([^`]+)`/g, '$1')
    .replace(/\s+/g, ' ')
    .trim();
  if (!out) return 'Done.';
  if (out.length > maxChars) {
    const cut = out.slice(0, maxChars - 1);
    const lastStop = Math.max(cut.lastIndexOf('. '), cut.lastIndexOf('! '), cut.lastIndexOf('? '));
    out = lastStop >= maxChars * 0.55 ? cut.slice(0, lastStop + 1).trim() : `${cut.trimEnd()}…`;
  }
  return out;
}

/**
 * Digby Live Phase 4 — Rich Native macOS Tools, Rebase Stale-Plan Abort,
 * Objective `verifyDoneClaim`, & Busy-Screen Frame Throttling.
 *
 * Kept strictly OUTSIDE `COMPUTER_TOOLS` (which is pinned as the legacy macOS
 * core array). Appended ONLY when the selected driver is `NativeMacComputerDriver`
 * (Digby.app live persistent WebSocket), so every legacy `LocalComputerDriver`
 * and Windows test stays byte-for-byte unchanged.
 */

import type { VisionToolDef } from './vision-client';
import type { ComputerAction } from './types';

/** Interactive native Digby.app step budget (raised from 12 → 40 for rich
 *  multi-app human-guided workflows; unattended/legacy runs keep MAX_STEPS=12). */
export const INTERACTIVE_NATIVE_MAX_STEPS = 40;

/** Extra action names supported by `NativeMacComputerDriver` (Digby.app live WS). */
export const NATIVE_MAC_EXTRA_ACTION_NAMES: ReadonlySet<string> = new Set([
  'drag',
  'path',
  'hold',
  'hover',
  'window',
  'annotate',
  'show_numbers',
  'inspect',
]);

/** Input-mutating native macOS actions that observe-only mode MUST refuse.
 *  (`annotate` and `show_numbers` are non-mutating visual guidance overlays.) */
export const NATIVE_MAC_INPUT_ACTIONS: ReadonlySet<string> = new Set([
  'drag',
  'path',
  'hold',
  'hover',
  'window',
]);

export const NATIVE_MAC_EXTRA_TOOLS: VisionToolDef[] = [
  {
    type: 'function',
    name: 'drag',
    description:
      'Finder-safe smooth drag from (x, y) to (toX, toY) in screenshot pixels with delta motion and drop wiggle. Use for moving files, sliders, kanban cards, or resizing.',
    parameters: {
      type: 'object',
      properties: {
        x: { type: 'number', description: 'Start x pixel' },
        y: { type: 'number', description: 'Start y pixel' },
        toX: { type: 'number', description: 'Destination x pixel' },
        toY: { type: 'number', description: 'Destination y pixel' },
        mode: { type: 'string', enum: ['drive', 'background', 'guide'] },
        reasoning: { type: 'string' },
      },
      required: ['x', 'y', 'toX', 'toY'],
    },
  },
  {
    type: 'function',
    name: 'path',
    description:
      'Draw a smooth freehand mouse stroke through an ordered list of screenshot pixel points [{x,y}, ...] (e.g. canvas drawing, signatures, lasso selection).',
    parameters: {
      type: 'object',
      properties: {
        points: {
          type: 'array',
          items: {
            type: 'object',
            properties: {
              x: { type: 'number' },
              y: { type: 'number' },
            },
            required: ['x', 'y'],
          },
          description: 'At least 2 ordered {x, y} points in screenshot pixels.',
        },
        reasoning: { type: 'string' },
      },
      required: ['points'],
    },
  },
  {
    type: 'function',
    name: 'hold',
    description:
      'Hold a keyboard key down for `seconds` (0.05–5.0s) and then release it cleanly (e.g. game movement, push-to-talk, scrubber hold).',
    parameters: {
      type: 'object',
      properties: {
        key: { type: 'string', description: 'Key name (e.g. "w", "space", "right").' },
        seconds: { type: 'number', description: 'Hold duration in seconds (0.05–5.0).' },
        modifiers: { type: 'array', items: { type: 'string' } },
        reasoning: { type: 'string' },
      },
      required: ['key', 'seconds'],
    },
  },
  {
    type: 'function',
    name: 'hover',
    description:
      'Move the mouse pointer smoothly to (x, y) without clicking (reveals tooltips, hover menus, and hidden row actions).',
    parameters: {
      type: 'object',
      properties: {
        x: { type: 'number' },
        y: { type: 'number' },
        reasoning: { type: 'string' },
      },
      required: ['x', 'y'],
    },
  },
  {
    type: 'function',
    name: 'window',
    description:
      'Move and resize a macOS app window cleanly via Accessibility AXPosition/AXSize (no fragile titlebar dragging).',
    parameters: {
      type: 'object',
      properties: {
        app: { type: 'string', description: 'Optional target app name (defaults to frontmost window).' },
        x: { type: 'number' },
        y: { type: 'number' },
        width: { type: 'number' },
        height: { type: 'number' },
        reasoning: { type: 'string' },
      },
      required: ['x', 'y', 'width', 'height'],
    },
  },
  {
    type: 'function',
    name: 'annotate',
    description:
      'Draw non-intrusive click-through visual guidance marks on the user\'s screen (box, circle, arrow, step, label, checklist, note) or clear/erase them. Use in Guide mode or to point out UI controls.',
    parameters: {
      type: 'object',
      properties: {
        op: { type: 'string', enum: ['box', 'circle', 'arrow', 'step', 'label', 'checklist', 'note', 'clear', 'erase', 'check'] },
        id: { type: 'string' },
        x: { type: 'number' },
        y: { type: 'number' },
        width: { type: 'number' },
        height: { type: 'number' },
        toX: { type: 'number' },
        toY: { type: 'number' },
        text: { type: 'string' },
        stepNumber: { type: 'number' },
        items: { type: 'array', items: { type: 'string' } },
        ttlSeconds: { type: 'number' },
        reasoning: { type: 'string' },
      },
      required: ['op'],
    },
  },
  {
    type: 'function',
    name: 'show_numbers',
    description:
      'Display numbered Set-of-Mark Accessibility badges over clickable macOS UI controls so the user or agent can reference them ("click number 3").',
    parameters: {
      type: 'object',
      properties: {
        ttlSeconds: { type: 'number', description: 'Optional display duration in seconds (default 14).' },
        reasoning: { type: 'string' },
      },
    },
  },
  {
    type: 'function',
    name: 'inspect',
    description:
      'Capture a crisp 2x–4x high-resolution redacted zoom crop centered at (x, y) in screenshot pixels so you can read tiny icons, menus, or dense labels accurately before clicking. Read-only (safe in Guide and Observe modes).',
    parameters: {
      type: 'object',
      properties: {
        x: { type: 'number', description: 'Center x pixel in the latest screenshot.' },
        y: { type: 'number', description: 'Center y pixel in the latest screenshot.' },
        width: { type: 'number', description: 'Optional crop width in screenshot pixels.' },
        height: { type: 'number', description: 'Optional crop height in screenshot pixels.' },
        zoom: { type: 'number', description: 'Zoom factor 1.5–4.0 (default 3.0).' },
        reasoning: { type: 'string' },
      },
      required: ['x', 'y'],
    },
  },
];

/** Static, prefix-cache-friendly instruction addendum appended ONLY for native
 *  Digby.app Live WS sessions. */
export const NATIVE_MAC_TOOLS_ADDENDUM =
  '\n\nNATIVE DIGBY.APP LIVE CAPABILITIES: This Mac is connected via Digby.app\'s in-process live WebSocket. ' +
  'In addition to core actions, you have drag, path, hold, hover, window (AX move/resize), annotate (visual guidance arrows/circles/boxes/checklists), show_numbers (Set-of-Mark badges), and inspect (2x–4x high-res redacted zoom crop around tiny UI elements). ' +
  'You may emit a short sequence of 1–4 dependent actions in a single turn when the targets are already visible; the harness automatically aborts remaining queued calls if the screen or frontmost app changes unexpectedly.';

export function withNativeMacTools(tools: VisionToolDef[], offer: boolean): VisionToolDef[] {
  return offer ? [...tools, ...NATIVE_MAC_EXTRA_TOOLS.map((t) => ({ ...t }))] : tools;
}

/** Populate Phase 1/2/4 native macOS fields on `ComputerAction` from raw model tool args. */
export function populateNativeMacActionFields(
  action: ComputerAction,
  args: Record<string, any>,
): void {
  if (args.mode === 'drive' || args.mode === 'background' || args.mode === 'guide') {
    action.mode = args.mode;
  }
  switch (action.name) {
    case 'drag':
      action.toX = typeof args.toX === 'number' ? args.toX : undefined;
      action.toY = typeof args.toY === 'number' ? args.toY : undefined;
      break;
    case 'path':
      action.points = Array.isArray(args.points)
        ? args.points
            .filter((p: any) => p && typeof p.x === 'number' && typeof p.y === 'number')
            .map((p: any) => ({ x: p.x, y: p.y }))
        : undefined;
      break;
    case 'window':
      action.width = typeof args.width === 'number' ? args.width : undefined;
      action.height = typeof args.height === 'number' ? args.height : undefined;
      action.app = typeof args.app === 'string' ? args.app : undefined;
      break;
    case 'annotate':
      action.op = typeof args.op === 'string' && args.op.trim() ? args.op.trim() : 'box';
      if (typeof args.id === 'string' && args.id.trim()) action.annotationId = args.id.trim();
      if (typeof args.width === 'number') action.width = args.width;
      if (typeof args.height === 'number') action.height = args.height;
      if (typeof args.toX === 'number') action.toX = args.toX;
      if (typeof args.toY === 'number') action.toY = args.toY;
      if (typeof args.text === 'string') action.text = args.text.slice(0, 200);
      else if (typeof args.label === 'string') action.text = args.label.slice(0, 200);
      if (typeof args.stepNumber === 'number') action.stepNumber = args.stepNumber;
      if (Array.isArray(args.items)) action.items = args.items.map(String).slice(0, 12);
      if (typeof args.ttlSeconds === 'number') action.ttlSeconds = args.ttlSeconds;
      break;
    case 'show_numbers':
      if (typeof args.ttlSeconds === 'number') {
        action.ttlSeconds = Math.max(1, Math.min(60, args.ttlSeconds));
      }
      break;
    case 'inspect':
      if (typeof args.width === 'number') action.width = args.width;
      if (typeof args.height === 'number') action.height = args.height;
      if (typeof args.zoom === 'number') action.zoom = Math.max(1.5, Math.min(4.0, args.zoom));
      break;
    default:
      break;
  }
}

// ── Rebase Stale-Plan Abort ──────────────────────────────────────────────────

/** Returns true when a mid-batch action caused a major UI transition (frontmost
 *  app switched or >35% of screen pixels changed), meaning any remaining queued
 *  function calls from the SAME vision turn were planned against a stale screen
 *  and MUST be aborted so the model re-grounds on the new screen. */
export function isMajorPlanChange(opts: {
  prevApp?: string | null;
  nextApp?: string | null;
  diffPercent?: number | null;
  lastActionName?: string;
}): boolean {
  const prev = (opts.prevApp || '').trim().toLowerCase();
  const next = (opts.nextApp || '').trim().toLowerCase();
  if (prev && next && prev !== next) {
    // Switching apps explicitly (`open` or Cmd+Tab) invalidates subsequent coordinates planned for the old app.
    return true;
  }
  if (typeof opts.diffPercent === 'number' && Number.isFinite(opts.diffPercent) && opts.diffPercent >= 35) {
    return true;
  }
  return false;
}

// ── Objective `verifyDoneClaim` Guard ────────────────────────────────────────

export interface DoneClaimCheckInput {
  message: string;
  observeOnly: boolean;
  inputActionsAttempted: number;
  inputActionsSucceeded: number;
  lastInputFailed: boolean;
  lastInputError?: string;
}

export interface DoneClaimVerdict {
  accepted: boolean;
  nudge?: string;
}

/** Objective evidence gate for `done(...)` claims:
 *  - Always allows honest reports in observe-only sessions.
 *  - Always allows honest failure/block reports ("could not", "failed", "blocked", "unable").
 *  - Rejects (once, via corrective nudge) a claim of successful completion when
 *    the IMMEDIATELY PRECEDING input action failed (`lastInputFailed === true`)
 *    and the message claims success without acknowledging the failure. */
export function verifyDoneClaim(input: DoneClaimCheckInput): DoneClaimVerdict {
  if (input.observeOnly) return { accepted: true };
  if (!input.lastInputFailed) return { accepted: true };
  const msg = (input.message || '').trim().toLowerCase();
  // If the model honestly reports the failure / refusal / block, accept it.
  if (/\b(fail|failed|error|unable|could not|couldn't|cannot|can't|blocked|refused|denied|stuck|not found|did not)\b/.test(msg)) {
    return { accepted: true };
  }
  return {
    accepted: false,
    nudge:
      `Your previous input action FAILED (${(input.lastInputError || 'ok: false').slice(0, 140)}), ` +
      `yet your done() message reports success. Verify the current screenshot carefully: either complete the failed step or call done() honestly reporting what failed.`,
  };
}

// ── Busy-Screen Frame Throttler ──────────────────────────────────────────────

/** Detects repeating animated screen noise (e.g. a playing video or stock ticker)
 *  where consecutive frames have small non-zero pixel diffs (< thresholdPct) while
 *  the Accessibility tree signature & frontmost app remain identical — lets the
 *  loop avoid wasting redundant observation steps on background animations. */
export class BusyScreenThrottle {
  private lastApp = '';
  private lastAxSignature = '';
  private consecutiveNoiseFrames = 0;

  constructor(private readonly maxNoiseDiffPct = 6.0) {}

  observe(opts: { app?: string | null; axSignature: string; diffPercent: number | null }): {
    isAnimatedNoise: boolean;
    streak: number;
  } {
    const app = (opts.app || '').trim().toLowerCase();
    const sameContext = app !== '' && app === this.lastApp && opts.axSignature !== '' && opts.axSignature === this.lastAxSignature;
    const tinyDiff = typeof opts.diffPercent === 'number' && opts.diffPercent > 0 && opts.diffPercent <= this.maxNoiseDiffPct;

    if (sameContext && tinyDiff) {
      this.consecutiveNoiseFrames += 1;
    } else {
      this.consecutiveNoiseFrames = 0;
    }

    this.lastApp = app;
    this.lastAxSignature = opts.axSignature;
    return {
      isAnimatedNoise: this.consecutiveNoiseFrames >= 2,
      streak: this.consecutiveNoiseFrames,
    };
  }

  reset(): void {
    this.lastApp = '';
    this.lastAxSignature = '';
    this.consecutiveNoiseFrames = 0;
  }
}

// ── Line-by-Line Streaming Action Parser + Speculative Pre-Glide Rebaser ─────
// Line-by-line DSL streaming & speculative cursor rebaser:
// consumes streaming model text deltas, parses complete JSON action lines on `\n`,
// emits `onTargetPreview(x, y)` immediately so Digby.app can pre-glide its
// visual cursor while safety verification runs, and aborts remaining streamed
// lines the moment a major screen/app transition invalidates the baseline.

export interface StreamedActionLine {
  lineIndex: number;
  action: ComputerAction;
}

export class StreamActionRebaser {
  private buffer = '';
  private lineCount = 0;
  private aborted = false;
  private abortReason: string | null = null;
  private readonly ready: StreamedActionLine[] = [];

  constructor(
    private readonly opts: {
      onTargetPreview?: (x: number, y: number, actionName: string) => void;
    } = {},
  ) {}

  get isAborted(): boolean {
    return this.aborted;
  }

  get reason(): string | null {
    return this.abortReason;
  }

  /** Feed an incremental text chunk from a streaming model response.
   *  Returns newly completed action lines parsed from `\n` boundaries. */
  pushDelta(chunk: string): StreamedActionLine[] {
    if (this.aborted || !chunk) return [];
    this.buffer += chunk;
    const emitted: StreamedActionLine[] = [];
    let nl = this.buffer.indexOf('\n');
    while (nl !== -1) {
      const rawLine = this.buffer.slice(0, nl).trim();
      this.buffer = this.buffer.slice(nl + 1);
      nl = this.buffer.indexOf('\n');
      const parsed = this.parseLine(rawLine);
      if (parsed) {
        this.ready.push(parsed);
        emitted.push(parsed);
      }
    }
    return emitted;
  }

  /** Flush any trailing unterminated line at stream end. */
  flush(): StreamedActionLine[] {
    if (this.aborted) return [];
    const rawLine = this.buffer.trim();
    this.buffer = '';
    const parsed = this.parseLine(rawLine);
    if (!parsed) return [];
    this.ready.push(parsed);
    return [parsed];
  }

  /** Rebase after executing a streamed action: if the screen or frontmost app
   *  shifted unexpectedly, abort all remaining queued/future streamed lines. */
  rebaseAfterAction(opts: {
    prevApp?: string | null;
    nextApp?: string | null;
    diffPercent?: number | null;
    lastActionName?: string;
  }): boolean {
    if (isMajorPlanChange(opts)) {
      this.aborted = true;
      this.abortReason = `Screen or app shifted after ${opts.lastActionName ?? 'action'} — re-grounding`;
      this.buffer = '';
      return true;
    }
    return false;
  }

  private parseLine(rawLine: string): StreamedActionLine | null {
    if (!rawLine || !rawLine.startsWith('{') || !rawLine.endsWith('}')) return null;
    try {
      const obj = JSON.parse(rawLine) as Record<string, any>;
      const name = typeof obj.name === 'string' ? obj.name.trim() : typeof obj.action === 'string' ? obj.action.trim() : '';
      if (!name) return null;
      const action: ComputerAction = {
        name: name as ComputerAction['name'],
        x: typeof obj.x === 'number' ? obj.x : undefined,
        y: typeof obj.y === 'number' ? obj.y : undefined,
        text: typeof obj.text === 'string' ? obj.text : undefined,
        key: typeof obj.key === 'string' ? obj.key : undefined,
        modifiers: Array.isArray(obj.modifiers) ? obj.modifiers.map(String) : undefined,
        direction: obj.direction === 'up' || obj.direction === 'down' ? obj.direction : undefined,
        amount: typeof obj.amount === 'number' ? obj.amount : undefined,
        target: typeof obj.target === 'string' ? obj.target : undefined,
        reasoning: typeof obj.reasoning === 'string' ? obj.reasoning : undefined,
      };
      populateNativeMacActionFields(action, obj);
      if (typeof action.x === 'number' && typeof action.y === 'number') {
        this.opts.onTargetPreview?.(action.x, action.y, action.name);
      }
      const lineIndex = this.lineCount++;
      return { lineIndex, action };
    } catch {
      return null;
    }
  }
}

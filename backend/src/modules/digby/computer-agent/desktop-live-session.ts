/**
 * Direct Standalone Digby Computer Use Live Engine (`DesktopLiveSession`).
 *
 * Runs directly on a connected `Digby.app` persistent WebSocket
 * (`wss://<host>/api/digby/desktop-live/ws`) — ZERO chat creation,
 * ZERO `chat_orchestrator` 20s detour, ZERO sidebar pollution!
 *
 * Architecture:
 *   1. Receives `{ type: 'live_turn', turnId, text, mode, runningApps, frontmostApp, speakReplies, ghost }`
 *      directly over the WebSocket from `DigbyLiveHUD`.
 *   2. Drives the user's Mac in-process over the SAME WebSocket (`cmd` <-> `result`),
 *      honoring per-device `acquireComputerUseLock` so background/chat runs cannot collide.
 *   3. Streams floating overlay updates directly back to `DigbyLiveHUD` & `AnnotationOverlay`:
 *        - `{ type: 'hud', op: 'working', title, mode, turnId, step }`
 *        - `{ type: 'hud', op: 'reply', id, text, streaming, speak }`
 *        - `{ type: 'hud', op: 'listening' | 'paused', reason? }`
 *   4. Mid-flight verbal steering (`live_steer`): immediately interrupts stale batched
 *      actions and injects `[LIVE USER STEERING]` into the very next step!
 *   5. Instant cancellation (`live_cancel`): aborts immediately (<20ms), sends `cancel`
 *      down the socket so Swift releases all held keys/buttons, and returns HUD to ready.
 *   6. Hardened with 4-tier `safety-gate.ts` (Tier 1 Hard Deny, Tier 2 native 320×180
 *      cropped `ApprovalCard` + speculative `target_preview`), observation state-epoch
 *      binding + conservative argument repair + screenshot compaction + evidence-gated
 *      completion, and 6-turn rolling 30-min short-term memory.
 */

import { randomUUID } from 'crypto';
import type {
  VisionChatResult,
  VisionInputItem,
  VisionToolDef,
} from './vision-client';
import {
  NATIVE_MAC_EXTRA_TOOLS,
  NATIVE_MAC_INPUT_ACTIONS,
  isMajorPlanChange,
  populateNativeMacActionFields,
} from './native-mac-tools';
import {
  TypedLineTracker,
  evaluateActionSafety,
  scrubScreenText,
} from './safety-gate';
import {
  LiveTaskHistory,
  ObservationEpochTracker,
  classifyExecutionRejection,
  compactVisionHistory,
  decodeJsonStrings,
  deriveShortTaskTitle,
  describeLiveActionTitle,
  formatOverlayReply,
  verifyLiveCompletion,
} from './live-session-guards';
import {
  elementSetFromObservation,
  normalizeElementId,
  planElementAction,
  renderElementList,
  type ElementActionName,
  type ElementSet,
} from './elements';
import type { ComputerAction, ComputerObservation } from './types';

function logWarn(message: string): void {
  try {
    // eslint-disable-next-line @typescript-eslint/no-var-requires
    const logger = require('../../../utils/logger').default;
    logger?.warn?.(message);
  } catch {
    // Unit-test environments without env.ts initialized
  }
}

async function defaultVisionCall(opts: {
  instructions: string;
  input: VisionInputItem[];
  tools: VisionToolDef[];
  reasoningEffort?: 'low' | 'medium' | 'high';
  maxTokens?: number;
  timeout?: number;
}): Promise<VisionChatResult> {
  // eslint-disable-next-line @typescript-eslint/no-var-requires
  const { visionChat } = require('./vision-client') as typeof import('./vision-client');
  return visionChat(opts);
}

async function defaultAcquireLock(userId: string, ttlMs: number, deviceId: string): Promise<string | null> {
  // eslint-disable-next-line @typescript-eslint/no-var-requires
  const { acquireComputerUseLock } = require('./use-lock') as typeof import('./use-lock');
  return acquireComputerUseLock(userId, ttlMs, deviceId);
}

async function defaultReleaseLock(userId: string, token: string, deviceId: string): Promise<void> {
  // eslint-disable-next-line @typescript-eslint/no-var-requires
  const { releaseComputerUseLock } = require('./use-lock') as typeof import('./use-lock');
  return releaseComputerUseLock(userId, token, deviceId);
}

async function defaultRecordHolder(
  userId: string,
  deviceId: string,
  info: { chatId: string | null; lane: string },
  ttlMs: number,
): Promise<void> {
  try {
    // eslint-disable-next-line @typescript-eslint/no-var-requires
    const { recordComputerUseHolder } = require('./use-lock') as typeof import('./use-lock');
    await recordComputerUseHolder(userId, deviceId, info, ttlMs);
  } catch {
    // Best-effort diagnostics only
  }
}

export type LiveSessionMode = 'drive' | 'background' | 'guide';

export interface LiveTurnRequest {
  turnId: string;
  text: string;
  mode: LiveSessionMode;
  runningApps?: string[];
  frontmostApp?: string;
  speakReplies?: boolean;
  ghost?: boolean;
}

export interface LiveSocketWriter {
  send(data: string): void;
}

export interface DesktopLiveSessionDeps {
  visionCall?: (opts: {
    instructions: string;
    input: VisionInputItem[];
    tools: VisionToolDef[];
    reasoningEffort?: 'low' | 'medium' | 'high';
    maxTokens?: number;
    timeout?: number;
  }) => Promise<VisionChatResult>;
  checkQuota?: (userId: string) => Promise<{ ok: true } | { ok: false; message: string }>;
  acquireLock?: (userId: string, ttlMs: number, deviceId: string) => Promise<string | null>;
  releaseLock?: (userId: string, token: string, deviceId: string) => Promise<void>;
  commandTimeoutMs?: number;
  maxSteps?: number;
  deadlineMs?: number;
}

const DEFAULT_LIVE_MAX_STEPS = 28;
const DEFAULT_LIVE_DEADLINE_MS = 180_000;
const DEFAULT_CMD_TIMEOUT_MS = 25_000;

const GUIDE_ONLY_TOOL_NAMES = new Set([
  'screenshot',
  'annotate',
  'show_numbers',
  'inspect',
  'wait',
  'done',
]);

const MUTATING_LIVE_ACTIONS = new Set([
  'click',
  'type',
  'key',
  'drag',
  'path',
  'hold',
  'window',
  'open',
  'click_element',
  'press',
  'set_value',
]);

const CORE_LIVE_TOOLS: VisionToolDef[] = [
  {
    type: 'function',
    name: 'screenshot',
    description: 'Capture a fresh screenshot and Accessibility element list of the user\'s Mac screen.',
    parameters: {
      type: 'object',
      properties: {
        reasoning: { type: 'string' },
      },
    },
  },
  {
    type: 'function',
    name: 'open',
    description:
      'Open or focus a macOS app by name (e.g. "Antigravity", "Safari", "Slack", "Notes", "Cursor") or open a URL in the default browser. Prefer this first when the user asks to open or switch to an app.',
    parameters: {
      type: 'object',
      properties: {
        target: { type: 'string', description: 'Exact macOS app name or absolute https:// URL.' },
        reasoning: { type: 'string' },
      },
      required: ['target'],
    },
  },
  {
    type: 'function',
    name: 'click',
    description: 'Click at image-pixel coordinates (x, y) of the MOST RECENT screenshot.',
    parameters: {
      type: 'object',
      properties: {
        x: { type: 'number' },
        y: { type: 'number' },
        button: { type: 'string', enum: ['left', 'right'] },
        clicks: { type: 'number', enum: [1, 2] },
        mode: { type: 'string', enum: ['drive', 'background', 'guide'] },
        reasoning: { type: 'string' },
      },
      required: ['x', 'y'],
    },
  },
  {
    type: 'function',
    name: 'click_element',
    description: 'Activate a labelled Accessibility element by its numeric ID from the latest element list (more accurate than raw pixels and works in Background mode).',
    parameters: {
      type: 'object',
      properties: {
        id: { type: 'number', description: 'Numeric element ID from the Accessibility list.' },
        reasoning: { type: 'string' },
      },
      required: ['id'],
    },
  },
  {
    type: 'function',
    name: 'set_value',
    description: 'Set the text value of a labelled Accessibility text field by its numeric ID.',
    parameters: {
      type: 'object',
      properties: {
        id: { type: 'number' },
        text: { type: 'string' },
        reasoning: { type: 'string' },
      },
      required: ['id', 'text'],
    },
  },
  {
    type: 'function',
    name: 'type',
    description: 'Type text at the current keyboard focus.',
    parameters: {
      type: 'object',
      properties: {
        text: { type: 'string' },
        reasoning: { type: 'string' },
      },
      required: ['text'],
    },
  },
  {
    type: 'function',
    name: 'key',
    description: 'Press a named key with optional modifiers (cmd, shift, ctrl, option).',
    parameters: {
      type: 'object',
      properties: {
        key: { type: 'string' },
        modifiers: { type: 'array', items: { type: 'string' } },
        reasoning: { type: 'string' },
      },
      required: ['key'],
    },
  },
  {
    type: 'function',
    name: 'scroll',
    description: 'Scroll up or down at optional (x, y) screenshot coordinates.',
    parameters: {
      type: 'object',
      properties: {
        direction: { type: 'string', enum: ['up', 'down'] },
        amount: { type: 'number' },
        x: { type: 'number' },
        y: { type: 'number' },
        reasoning: { type: 'string' },
      },
      required: ['direction'],
    },
  },
  {
    type: 'function',
    name: 'wait',
    description: 'Wait 0.5–6 seconds for an app or page to finish loading, then capture a fresh screenshot.',
    parameters: {
      type: 'object',
      properties: {
        seconds: { type: 'number' },
        reasoning: { type: 'string' },
      },
    },
  },
  {
    type: 'function',
    name: 'done',
    description:
      'Finish the live turn and display a crisp 1–3 sentence reply in the floating Digby Computer Use overlay capsule (and speak it aloud when voice replies are on).',
    parameters: {
      type: 'object',
      properties: {
        message: {
          type: 'string',
          description: 'Concise, natural human-facing summary (1–3 sentences, no markdown walls, no UUIDs).',
        },
      },
      required: ['message'],
    },
  },
];

function buildLiveTools(mode: LiveSessionMode): VisionToolDef[] {
  const all = [...CORE_LIVE_TOOLS, ...NATIVE_MAC_EXTRA_TOOLS.map((t) => ({ ...t }))];
  if (mode === 'guide') {
    return all.filter((t) => GUIDE_ONLY_TOOL_NAMES.has(t.name));
  }
  return all;
}

function buildLiveSystemPrompt(mode: LiveSessionMode): string {
  const modeGuidance =
    mode === 'guide'
      ? 'MODE: GUIDE (STRICT READ-ONLY). You MUST NOT click, type, or mutate anything. Use `annotate` (curved arrows, circles, boxes, numbered steps, checklists, notes) and `show_numbers` to visually show the user where to click on their Mac, then call `done` with a short spoken/overlay explanation.'
      : mode === 'background'
        ? 'MODE: BACKGROUND. Prefer Accessibility tools (`click_element`, `set_value`) and `mode: "background"` so the user keeps their mouse pointer free whenever possible.'
        : 'MODE: DRIVE (AUTONOMOUS COMPUTER USE). Act immediately and decisively on the user\'s Mac — open apps, click, type, scroll, arrange windows, or draw annotations as requested.';

  return [
    'You are Digby Live, a real-time macOS computer-use co-pilot running inside a minimalist floating overlay.',
    modeGuidance,
    'CORE RULES:',
    '1. NEVER invent placeholder URLs or launch a separate web browser unless the user explicitly asked to visit a website.',
    '2. When the user asks to open or switch to a Mac app (even with speech-to-text typos like "anti-gravity app" -> "Antigravity"), match it against the Running Apps list or standard macOS app names and call `open({ target: "<AppName>" })` immediately on Step 1.',
    '3. If the user simply asks a question about what is on their screen (e.g. "what error is that?", "summarize this"), inspect the screenshot and call `done` directly in 1 turn — no unnecessary clicks.',
    '4. Always click in the pixel coordinate space of the MOST RECENT screenshot, or prefer `click_element` / `set_value` using Accessibility element IDs when available. Use `inspect` to zoom in 2x–4x on small/dense UI elements.',
    '5. If `[LIVE USER STEERING]` arrives mid-run, adapt immediately to the user\'s clarification.',
    '6. Keep your `done(message)` crisp and natural (1–3 short sentences suitable for a floating overlay reply capsule & spoken voice — no raw UUIDs, no tool narration, no markdown headers).',
    '7. Respect safety boundaries: never bypass password/secure-field blocks or destructive-action denials; if the user denies an approval card, stop cleanly and say so.',
  ].join('\n');
}

async function defaultCheckQuota(userId: string): Promise<{ ok: true } | { ok: false; message: string }> {
  try {
    const { guardOrgSend } = await import('../org/org-quota.service');
    await guardOrgSend(userId);
    return { ok: true };
  } catch (err: any) {
    const name = String(err?.name || '');
    if (
      name === 'OrgQuotaExceededError' ||
      name === 'SpendCapReachedError' ||
      name === 'EmailVerificationRequiredError' ||
      name === 'BillingAdmissionRefusedError'
    ) {
      return { ok: false, message: err?.message || 'Usage limit reached for this account.' };
    }
    return { ok: true };
  }
}

interface PendingCommand {
  resolve: (res: Record<string, unknown>) => void;
  reject: (err: Error) => void;
  timer: ReturnType<typeof setTimeout>;
}

export class DesktopLiveSession {
  private readonly history = new LiveTaskHistory();
  private readonly pendingCmds = new Map<string, PendingCommand>();
  private readonly epochTracker = new ObservationEpochTracker();
  private readonly typedLineTracker = new TypedLineTracker();
  private activeEpoch = 0;
  private running = false;
  private activeTurnId: string | null = null;
  private pendingSteers: string[] = [];
  private steerInterrupt = false;
  private disposed = false;

  constructor(
    private readonly ws: LiveSocketWriter,
    private readonly userId: string,
    private readonly deviceId: string,
    private readonly deps: DesktopLiveSessionDeps = {},
  ) {}

  get isRunning(): boolean {
    return this.running;
  }

  /** Route a `result` frame received on the WebSocket. Returns true if it
   *  belonged to a command dispatched by this direct Live session. */
  handleCommandResult(cmdId: string, result: Record<string, unknown>): boolean {
    const pending = this.pendingCmds.get(cmdId);
    if (!pending) return false;
    this.pendingCmds.delete(cmdId);
    clearTimeout(pending.timer);
    pending.resolve(result);
    return true;
  }

  /** Clear short-term rolling session history (e.g. when closing the HUD). */
  resetHistory(): void {
    this.history.clear();
  }

  /** Immediately cancel any running turn (Double-Esc, Stop button, or Human Takeover). */
  cancel(reason = 'Stopped'): void {
    this.activeEpoch += 1;
    this.pendingSteers = [];
    this.steerInterrupt = true;
    const wasRunning = this.running;
    this.running = false;
    this.activeTurnId = null;

    for (const [cmdId, p] of this.pendingCmds.entries()) {
      this.pendingCmds.delete(cmdId);
      clearTimeout(p.timer);
      p.reject(new Error(`LIVE_CANCELLED: ${reason}`));
    }

    this.safeSend({ type: 'cancel', reason });
    if (wasRunning) {
      this.safeSend({
        type: 'hud',
        op: 'paused',
        reason: deriveShortTaskTitle(reason, 'Stopped'),
      });
    }
  }

  /** Inject a live mid-flight verbal steering note into the running turn,
   *  or start a fresh turn if idle. */
  steer(text: string): boolean {
    const cleaned = String(text || '').trim();
    if (!cleaned || this.disposed) return false;
    if (!this.running) return false;
    this.pendingSteers.push(cleaned);
    this.steerInterrupt = true;
    this.safeSend({
      type: 'hud',
      op: 'working',
      title: deriveShortTaskTitle(cleaned, 'Adjusting…'),
      turnId: this.activeTurnId,
    });
    return true;
  }

  /** Clean up on WebSocket disconnect. */
  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    this.cancel('disconnected');
  }

  /** Start a standalone Digby Computer Use Live turn directly on this WebSocket.
   *  If a turn is already running, converts the message into mid-flight steering
   *  (never creating competing parallel loops or queuing chat messages!). */
  async startTurn(req: LiveTurnRequest): Promise<void> {
    const rawText = String(req.text || '').trim();
    if (!rawText || this.disposed) return;

    if (this.running) {
      this.steer(rawText);
      return;
    }

    const mode: LiveSessionMode =
      req.mode === 'guide' || req.mode === 'background' ? req.mode : 'drive';
    const turnId = (req.turnId || `lt_${randomUUID().replace(/-/g, '').slice(0, 12)}`).trim();
    const speakReplies = req.speakReplies !== false;

    this.activeEpoch += 1;
    const myEpoch = this.activeEpoch;
    this.running = true;
    this.activeTurnId = turnId;
    this.pendingSteers = [];
    this.steerInterrupt = false;
    this.typedLineTracker.reset();

    const shortTitle = deriveShortTaskTitle(rawText, mode === 'guide' ? 'Guiding' : 'Working');
    this.safeSend({ type: 'hud', op: 'working', title: shortTitle, mode, turnId, step: 0 });

    // 1. Ghost guard: never silently call hosted cloud vision on a Ghost session
    if (req.ghost === true) {
      this.finishTurn(myEpoch, turnId, mode, rawText, 'Ghost Live mode stays strictly local on your Mac — cloud vision is blocked.', false);
      return;
    }

    // 2. Quota preflight
    const quotaFn = this.deps.checkQuota ?? defaultCheckQuota;
    const quota = await quotaFn(this.userId);
    if (!this.isCurrent(myEpoch)) return;
    if (!quota.ok) {
      this.finishTurn(myEpoch, turnId, mode, rawText, quota.message, speakReplies);
      return;
    }

    // 3. Per-device single-driver lock so chat/supervisor runs never fight Live
    const deadlineMs = this.deps.deadlineMs ?? DEFAULT_LIVE_DEADLINE_MS;
    const lockAcquire = this.deps.acquireLock ?? defaultAcquireLock;
    const lockRelease = this.deps.releaseLock ?? defaultReleaseLock;
    const lockToken = await lockAcquire(this.userId, deadlineMs + 30_000, this.deviceId);
    if (!this.isCurrent(myEpoch)) {
      if (lockToken) await lockRelease(this.userId, lockToken, this.deviceId).catch(() => undefined);
      return;
    }
    if (!lockToken) {
      this.finishTurn(
        myEpoch,
        turnId,
        mode,
        rawText,
        'Another Digby session is currently driving this Mac. Try again in a moment.',
        speakReplies,
      );
      return;
    }
    if (!this.deps.acquireLock) {
      void defaultRecordHolder(
        this.userId,
        this.deviceId,
        { chatId: null, lane: 'digby-live-overlay' },
        deadlineMs + 30_000,
      );
    }

    const startedAt = Date.now();
    const maxSteps = this.deps.maxSteps ?? DEFAULT_LIVE_MAX_STEPS;
    const tools = buildLiveTools(mode);
    const toolMap = new Map<string, VisionToolDef>(tools.map((t) => [t.name, t]));
    const instructions = buildLiveSystemPrompt(mode);
    const visionFn = this.deps.visionCall ?? defaultVisionCall;

    try {
      // 4. Initial live screenshot + AX capture in-process on Digby.app
      const initialObs = await this.sendAction(myEpoch, { name: 'screenshot', mode });
      if (!this.isCurrent(myEpoch)) return;

      if (!initialObs.ok || !initialObs.screenshotBase64) {
        const errMsg = initialObs.heldReason
          ? 'Screen capture paused while a password field is active. Close or unfocus it and try again.'
          : (initialObs.error || 'Could not capture your Mac screen. Check Screen Recording permission for Digby.');
        this.finishTurn(myEpoch, turnId, mode, rawText, errMsg, speakReplies);
        return;
      }

      this.epochTracker.record(initialObs as any);
      let latestElements: ElementSet | null = elementSetFromObservation(initialObs, 'macos') ?? null;
      let lastFrontmost = typeof initialObs.frontmostApp === 'string' ? initialObs.frontmostApp : undefined;

      const contextLines: string[] = [
        `User request: ${rawText}`,
        `Active mode: ${mode}`,
        `Screen: ${initialObs.imageWidth ?? 1280}x${initialObs.imageHeight ?? 800}` +
          (lastFrontmost ? `, frontmost app: ${scrubScreenText(lastFrontmost)}` : '') +
          (initialObs.frontmostWindow ? ` (${scrubScreenText(String(initialObs.frontmostWindow))})` : ''),
      ];
      if (Array.isArray(req.runningApps) && req.runningApps.length > 0) {
        const cleanApps = req.runningApps
          .map((a) => scrubScreenText(String(a)))
          .filter(Boolean)
          .slice(0, 40);
        if (cleanApps.length > 0) {
          contextLines.push(`Running apps on this Mac: ${cleanApps.join(', ')}`);
        }
      }
      const historyBlock = this.history.formatHint();
      if (historyBlock) {
        contextLines.push(historyBlock);
      }
      if (latestElements && latestElements.elements.length > 0) {
        contextLines.push(renderElementList(latestElements));
      }

      const inputItems: VisionInputItem[] = [
        {
          role: 'user',
          content: [
            { type: 'input_text', text: contextLines.join('\n\n') },
            { type: 'input_image', image_url: `data:image/jpeg;base64,${initialObs.screenshotBase64}` },
          ],
        },
      ];

      let steps = 0;
      let lastInputFailed = false;
      let lastInputError: string | undefined;
      let lastClickUnverified = false;
      let sawPostActionObservation = false;
      let doneNudges = 0;
      let unknownToolNudges = 0;
      let finalReply = '';

      while (this.isCurrent(myEpoch) && steps < maxSteps && Date.now() - startedAt < deadlineMs) {
        // Drain any live verbal steering notes before calling the vision model
        const steers = this.drainSteers();
        if (steers.length > 0) {
          inputItems.push({
            role: 'user',
            content: [
              {
                type: 'input_text',
                text: `[LIVE USER STEERING — follow this immediately]: ${steers.join(' ')}`,
              },
            ],
          });
        }

        const compacted = compactVisionHistory(inputItems, 2);
        const turnRes = await visionFn({
          instructions,
          input: compacted,
          tools,
          reasoningEffort: 'low',
          maxTokens: 2048,
          timeout: Math.min(45_000, Math.max(8_000, deadlineMs - (Date.now() - startedAt))),
        });
        if (!this.isCurrent(myEpoch)) return;

        // Direct text reply with zero tool calls (e.g. "what error is on my screen?")
        if (!turnRes.functionCalls || turnRes.functionCalls.length === 0) {
          finalReply = formatOverlayReply(turnRes.text || 'Done.');
          break;
        }

        let finished = false;
        let nudged = false;
        let stepActionCount = 0;
        const maxBatch = Math.min(4, turnRes.functionCalls.length);

        for (let i = 0; i < maxBatch; i++) {
          if (!this.isCurrent(myEpoch)) return;
          // If the user spoke a live steering correction mid-batch, abort remaining stale calls!
          if (this.steerInterrupt && i > 0) {
            this.steerInterrupt = false;
            break;
          }

          const call = turnRes.functionCalls[i];
          const toolDef = toolMap.get(call.name);
          let parsedArgs: Record<string, unknown> = {};
          try {
            const rawParsed = JSON.parse(call.arguments || '{}');
            if (rawParsed && typeof rawParsed === 'object' && !Array.isArray(rawParsed)) {
              const repaired = decodeJsonStrings(
                rawParsed as Record<string, unknown>,
                toolDef?.parameters,
              );
              parsedArgs = repaired.args;
            }
          } catch {
            parsedArgs = {};
          }

          inputItems.push({
            type: 'function_call',
            call_id: call.callId,
            name: call.name,
            arguments: JSON.stringify(parsedArgs),
          });

          // Handle `done`
          if (call.name === 'done') {
            const rawMsg = typeof parsedArgs.message === 'string' ? parsedArgs.message : turnRes.text || 'Done.';
            const verdict = verifyLiveCompletion({
              message: rawMsg,
              mode,
              lastInputFailed,
              lastInputError,
              lastClickUnverified,
              stepsTaken: steps,
              sawPostActionObservation,
            });
            if (!verdict.accepted && doneNudges < 1) {
              doneNudges += 1;
              nudged = true;
              inputItems.push({
                type: 'function_call_output',
                call_id: call.callId,
                output: JSON.stringify({ ok: false, error: verdict.nudge }),
              });
              break;
            }
            finalReply = formatOverlayReply(rawMsg);
            finished = true;
            break;
          }

          // Reject unknown or Guide-mode-forbidden tool calls cleanly
          if (!toolDef) {
            inputItems.push({
              type: 'function_call_output',
              call_id: call.callId,
              output: JSON.stringify({
                ok: false,
                error:
                  mode === 'guide'
                    ? `GUIDE_MODE_READONLY: tool '${call.name}' is disabled in Guide mode — use annotate/show_numbers/done.`
                    : `Unknown tool '${call.name}'.`,
              }),
            });
            if (unknownToolNudges < 1) {
              unknownToolNudges += 1;
              nudged = true;
            }
            continue;
          }

          steps += 1;
          stepActionCount += 1;

          // Build normalized ComputerAction
          const action: ComputerAction = {
            name: call.name as any,
            mode:
              mode === 'guide'
                ? 'guide'
                : parsedArgs.mode === 'background' || parsedArgs.mode === 'drive'
                  ? (parsedArgs.mode as 'background' | 'drive')
                  : mode,
            x: typeof parsedArgs.x === 'number' ? parsedArgs.x : undefined,
            y: typeof parsedArgs.y === 'number' ? parsedArgs.y : undefined,
            button: parsedArgs.button === 'right' ? 'right' : 'left',
            clicks: parsedArgs.clicks === 2 ? 2 : 1,
            text: typeof parsedArgs.text === 'string' ? parsedArgs.text : undefined,
            key: typeof parsedArgs.key === 'string' ? parsedArgs.key : undefined,
            modifiers: Array.isArray(parsedArgs.modifiers) ? parsedArgs.modifiers.map(String) : undefined,
            direction: parsedArgs.direction === 'up' ? 'up' : 'down',
            amount: typeof parsedArgs.amount === 'number' ? parsedArgs.amount : undefined,
            target: typeof parsedArgs.target === 'string' ? parsedArgs.target : undefined,
            seconds: typeof parsedArgs.seconds === 'number' ? parsedArgs.seconds : undefined,
            reasoning: typeof parsedArgs.reasoning === 'string' ? parsedArgs.reasoning : undefined,
          };
          populateNativeMacActionFields(action, parsedArgs);

          // Resolve AX element actions (`click_element`, `set_value`) against latest ElementSet
          if (call.name === 'click_element' || call.name === 'set_value') {
            const elemId = normalizeElementId(parsedArgs.id);
            if (!elemId || !latestElements) {
              inputItems.push({
                type: 'function_call_output',
                call_id: call.callId,
                output: JSON.stringify({ ok: false, error: 'Element ID not found in latest Accessibility list.' }),
              });
              continue;
            }
            const planned = planElementAction(latestElements, {
              name: call.name as ElementActionName,
              id: elemId,
              value: typeof parsedArgs.text === 'string' ? parsedArgs.text : undefined,
            });
            if (!planned.ok) {
              inputItems.push({
                type: 'function_call_output',
                call_id: call.callId,
                output: JSON.stringify({ ok: false, error: planned.error }),
              });
              continue;
            }
            action.element = planned.element;
          }

          // Handle `wait` locally without spamming Mac
          if (call.name === 'wait') {
            const waitSec = Math.max(0.5, Math.min(6, typeof parsedArgs.seconds === 'number' ? parsedArgs.seconds : 1.5));
            this.safeSend({ type: 'hud', op: 'working', title: 'Waiting…', mode, turnId, step: steps });
            await new Promise<void>((r) => setTimeout(r, Math.round(waitSec * 1000)));
            if (!this.isCurrent(myEpoch)) return;
            const shot = await this.sendAction(myEpoch, { name: 'screenshot', mode });
            if (!this.isCurrent(myEpoch)) return;
            this.appendObservation(inputItems, call.callId, shot, (els, fm) => {
              if (els) latestElements = els;
              if (fm) lastFrontmost = fm;
            });
            continue;
          }

          // 4-Tier Safety Gate (Hard Deny Tier 1, Visual Cropped ApprovalCard Tier 2)
          const accumulatedTypedLine = this.typedLineTracker.observe(action);
          const safety = evaluateActionSafety(action, {
            frontmostApp: lastFrontmost,
            targetLabel: action.element?.name || action.element_target || action.target,
            targetRole: action.element?.role,
            accumulatedTypedLine,
          });
          if (safety.decision === 'deny') {
            inputItems.push({
              type: 'function_call_output',
              call_id: call.callId,
              output: JSON.stringify({
                ok: false,
                error: `SAFETY_TIER1_DENY (${safety.category ?? 'policy'}): ${safety.reason}`,
              }),
            });
            lastInputFailed = true;
            lastInputError = safety.reason;
            break;
          }
          if (safety.decision === 'confirm') {
            const tx = typeof action.x === 'number' ? action.x : action.element?.centre?.x;
            const ty = typeof action.y === 'number' ? action.y : action.element?.centre?.y;
            if (typeof tx === 'number' && typeof ty === 'number') {
              void this.sendAction(myEpoch, {
                name: 'target_preview',
                x: Math.round(tx),
                y: Math.round(ty),
                includeScreenshot: false,
              }).catch(() => undefined);
            }
            this.safeSend({ type: 'hud', op: 'working', title: 'Waiting for approval', mode, turnId, step: steps });
            const approvalRes = await this.sendAction(
              myEpoch,
              {
                name: 'approval_card',
                title: `Confirm ${action.name}`,
                detail: safety.reason,
                targetLabel: action.element?.name || action.target || lastFrontmost,
                ...(typeof tx === 'number' && typeof ty === 'number' ? { x: Math.round(tx), y: Math.round(ty) } : {}),
                timeoutSeconds: 24,
                includeScreenshot: false,
              },
              30_000,
            );
            if (!this.isCurrent(myEpoch)) return;
            if (approvalRes.approved !== true) {
              inputItems.push({
                type: 'function_call_output',
                call_id: call.callId,
                output: JSON.stringify({
                  ok: false,
                  error: `USER_DENIED_APPROVAL_CARD (${safety.category ?? 'confirm'}): User declined confirmation.`,
                }),
              });
              lastInputFailed = true;
              lastInputError = 'User declined confirmation.';
              break;
            }
          }

          // Update overlay pill title for this action
          const actionTitle = describeLiveActionTitle(call.name, parsedArgs);
          this.safeSend({ type: 'hud', op: 'working', title: actionTitle, mode, turnId, step: steps });

          // Build wire payload bound to latest observation epoch
          const wirePayload = this.buildWireAction(action, i < maxBatch - 1);
          const boundPayload = MUTATING_LIVE_ACTIONS.has(call.name)
            ? this.epochTracker.bindCommand(wirePayload)
            : wirePayload;

          const prevApp = lastFrontmost;
          const obs = await this.sendAction(myEpoch, boundPayload);
          if (!this.isCurrent(myEpoch)) return;

          const isMutating = MUTATING_LIVE_ACTIONS.has(call.name) || NATIVE_MAC_INPUT_ACTIONS.has(call.name);
          if (isMutating) {
            sawPostActionObservation = true;
            if (obs.ok) {
              lastInputFailed = false;
              lastInputError = undefined;
              lastClickUnverified =
                (call.name === 'click' || call.name === 'click_element') &&
                (obs as any).targetPatchChanged === false &&
                typeof (obs as any).diffPercent === 'number' &&
                (obs as any).diffPercent === 0;
            } else {
              lastInputFailed = true;
              lastInputError = obs.error || 'Action failed';
              lastClickUnverified = false;
            }
          }

          this.appendObservation(inputItems, call.callId, obs, (els, fm) => {
            if (els) latestElements = els;
            if (fm) lastFrontmost = fm;
          });

          // Rebase stale-plan abort: if action failed or frontmost
          // app / screen changed significantly mid-batch, stop executing remaining
          // batched calls and re-ground immediately on the new screenshot!
          const nextApp = typeof obs.frontmostApp === 'string' ? obs.frontmostApp : prevApp;
          const diffPct = typeof (obs as any).diffPercent === 'number' ? (obs as any).diffPercent : null;
          if (!obs.ok || isMajorPlanChange({ prevApp, nextApp, diffPercent: diffPct, lastActionName: call.name })) {
            break;
          }
        }

        if (finished) break;
        // A rejected done() pushed a nudge the model must see on the next turn
        // even when it was the only call in the batch (stepActionCount === 0).
        if (stepActionCount === 0 && !nudged) break;
      }

      if (!this.isCurrent(myEpoch)) return;
      if (!finalReply) {
        finalReply =
          steps >= maxSteps
            ? 'Paused after reaching the step limit — tell me if you want me to keep going.'
            : 'Done.';
      }
      this.finishTurn(myEpoch, turnId, mode, rawText, finalReply, speakReplies);
    } catch (err: any) {
      if (!this.isCurrent(myEpoch)) return;
      const errMsg = String(err?.message || err || 'Live session error');
      if (errMsg.startsWith('LIVE_CANCELLED:')) return;
      logWarn(`desktop-live-session: turn ${turnId} failed for user ${this.userId}: ${errMsg}`);
      this.finishTurn(
        myEpoch,
        turnId,
        mode,
        rawText,
        formatOverlayReply(`Couldn't finish that: ${errMsg}`, 220),
        speakReplies,
      );
    } finally {
      await lockRelease(this.userId, lockToken, this.deviceId).catch(() => undefined);
      if (this.activeEpoch === myEpoch) {
        this.running = false;
        this.activeTurnId = null;
      }
    }
  }

  // ── Internal helpers ───────────────────────────────────────────────────────

  private isCurrent(epoch: number): boolean {
    return !this.disposed && this.activeEpoch === epoch;
  }

  private drainSteers(): string[] {
    if (this.pendingSteers.length === 0) return [];
    const copy = this.pendingSteers;
    this.pendingSteers = [];
    this.steerInterrupt = false;
    return copy;
  }

  private finishTurn(
    epoch: number,
    turnId: string,
    mode: LiveSessionMode,
    requestText: string,
    replyText: string,
    speak: boolean,
  ): void {
    if (!this.isCurrent(epoch)) return;
    const cleanReply = formatOverlayReply(replyText);
    this.history.add({ request: requestText, result: cleanReply, mode });
    this.running = false;
    this.activeTurnId = null;
    this.safeSend({
      type: 'hud',
      op: 'reply',
      id: turnId,
      text: cleanReply,
      streaming: false,
      speak,
    });
    this.safeSend({ type: 'hud', op: 'listening' });
  }

  private buildWireAction(action: ComputerAction, isMidBatch: boolean): Record<string, unknown> {
    const payload: Record<string, unknown> = {
      name: action.name,
      ...(action.mode ? { mode: action.mode } : {}),
      // Always request a screenshot on the last action or after state-changing ops so rebase works
      includeScreenshot: true,
    };

    switch (action.name) {
      case 'screenshot':
        break;
      case 'click':
        payload.x = Math.round(action.x ?? 0);
        payload.y = Math.round(action.y ?? 0);
        payload.button = action.button === 'right' ? 'right' : 'left';
        payload.clicks = action.clicks === 2 ? 2 : 1;
        break;
      case 'hover':
        payload.x = Math.round(action.x ?? 0);
        payload.y = Math.round(action.y ?? 0);
        payload.includeScreenshot = !isMidBatch;
        break;
      case 'drag':
        payload.x = Math.round(action.x ?? 0);
        payload.y = Math.round(action.y ?? 0);
        payload.toX = Math.round(action.toX ?? 0);
        payload.toY = Math.round(action.toY ?? 0);
        break;
      case 'path':
        payload.points = (action.points || []).map((p) => ({ x: Math.round(p.x), y: Math.round(p.y) }));
        break;
      case 'type':
        payload.text = String(action.text ?? '');
        break;
      case 'key':
        payload.key = String(action.key ?? '');
        payload.modifiers = Array.isArray(action.modifiers) ? action.modifiers : [];
        break;
      case 'hold':
        payload.key = String(action.key ?? '');
        payload.seconds = typeof action.seconds === 'number' ? action.seconds : 0.5;
        payload.modifiers = Array.isArray(action.modifiers) ? action.modifiers : [];
        break;
      case 'scroll':
        payload.direction = action.direction === 'up' ? 'up' : 'down';
        payload.amount = typeof action.amount === 'number' && action.amount > 0 ? Math.round(action.amount) : 10;
        if (typeof action.x === 'number' && typeof action.y === 'number') {
          payload.x = Math.round(action.x);
          payload.y = Math.round(action.y);
        }
        break;
      case 'open':
        payload.target = String(action.target ?? '');
        break;
      case 'window':
        payload.x = Math.round(action.x ?? 0);
        payload.y = Math.round(action.y ?? 0);
        payload.width = Math.round(action.width ?? 640);
        payload.height = Math.round(action.height ?? 480);
        if (action.app) payload.app = String(action.app);
        break;
      case 'annotate':
        if (action.op) payload.op = action.op;
        if (action.annotationId) payload.id = action.annotationId;
        if (typeof action.x === 'number') payload.x = Math.round(action.x);
        if (typeof action.y === 'number') payload.y = Math.round(action.y);
        if (typeof action.width === 'number') payload.width = Math.round(action.width);
        if (typeof action.height === 'number') payload.height = Math.round(action.height);
        if (typeof action.toX === 'number') payload.toX = Math.round(action.toX);
        if (typeof action.toY === 'number') payload.toY = Math.round(action.toY);
        if (typeof action.text === 'string') payload.text = action.text;
        if (Array.isArray(action.items)) payload.items = action.items;
        if (typeof action.stepNumber === 'number') payload.stepNumber = action.stepNumber;
        if (typeof action.ttlSeconds === 'number') payload.ttlSeconds = action.ttlSeconds;
        payload.includeScreenshot = false;
        break;
      case 'show_numbers':
        if (typeof action.ttlSeconds === 'number') payload.ttlSeconds = action.ttlSeconds;
        payload.includeScreenshot = false;
        break;
      case 'inspect':
        payload.x = Math.round(action.x ?? 0);
        payload.y = Math.round(action.y ?? 0);
        if (typeof action.width === 'number') payload.width = Math.round(action.width);
        if (typeof action.height === 'number') payload.height = Math.round(action.height);
        if (typeof action.zoom === 'number') payload.zoom = action.zoom;
        break;
      case 'click_element':
      case 'press':
      case 'set_value': {
        const el = action.element;
        if (el?.source === 'ax' && el.ref && el.axAction) {
          payload.name = 'ax_action';
          payload.ref = el.ref;
          payload.axAction = el.axAction;
          payload.expect = {
            role: el.role,
            ...(el.subrole ? { subrole: el.subrole } : {}),
            ...(el.name ? { title: el.name } : {}),
          };
          if (action.name === 'set_value') payload.value = String(action.text ?? '');
        } else if (el?.centre) {
          payload.name = 'click';
          payload.x = el.centre.x;
          payload.y = el.centre.y;
          payload.button = el.button === 'right' ? 'right' : 'left';
          payload.clicks = el.clicks === 2 ? 2 : 1;
        }
        break;
      }
      default:
        break;
    }
    return payload;
  }

  private appendObservation(
    inputItems: VisionInputItem[],
    callId: string,
    obs: ComputerObservation & Record<string, any>,
    onUpdate: (els: ElementSet | null, frontmost?: string) => void,
  ): void {
    if (obs.ok && obs.screenshotBase64) {
      this.epochTracker.record(obs as any);
    }
    const els = obs.ok ? (elementSetFromObservation(obs, 'macos') ?? null) : null;
    const frontmost = typeof obs.frontmostApp === 'string' ? obs.frontmostApp : undefined;
    onUpdate(els, frontmost);

    const summary: Record<string, unknown> = {
      ok: Boolean(obs.ok),
      ...(obs.error ? { error: obs.error } : {}),
      ...(obs.actionNote ? { note: obs.actionNote } : {}),
      ...(frontmost ? { frontmostApp: scrubScreenText(frontmost) } : {}),
      ...(typeof obs.targetPatchChanged === 'boolean' ? { targetPatchChanged: obs.targetPatchChanged } : {}),
      ...(typeof obs.stateId === 'string' ? { stateId: obs.stateId } : {}),
    };
    if (!obs.ok && obs.error) {
      const recovery = classifyExecutionRejection(obs.error);
      summary.recovery = recovery.guidance;
    }

    inputItems.push({
      type: 'function_call_output',
      call_id: callId,
      output: JSON.stringify(summary),
    });

    if (obs.screenshotBase64) {
      const parts: Array<{ type: 'input_text'; text: string } | { type: 'input_image'; image_url: string }> = [];
      const metaLine =
        `Fresh screenshot (${obs.imageWidth ?? 1280}x${obs.imageHeight ?? 800}` +
        (frontmost ? `, frontmost: ${scrubScreenText(frontmost)}` : '') +
        (obs.frontmostWindow ? ` — ${scrubScreenText(String(obs.frontmostWindow))}` : '') +
        ')';
      const elText = els && els.elements.length > 0 ? `\n${renderElementList(els)}` : '';
      parts.push({ type: 'input_text', text: metaLine + elText });
      parts.push({ type: 'input_image', image_url: `data:image/jpeg;base64,${obs.screenshotBase64}` });
      inputItems.push({ role: 'user', content: parts });
    }
  }

  private async sendAction(
    epoch: number,
    action: Record<string, unknown>,
    timeoutMs = this.deps.commandTimeoutMs ?? DEFAULT_CMD_TIMEOUT_MS,
  ): Promise<ComputerObservation & Record<string, any>> {
    if (!this.isCurrent(epoch)) {
      throw new Error('LIVE_CANCELLED: stale epoch');
    }
    const cmdId = `live_${randomUUID().replace(/-/g, '').slice(0, 14)}`;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pendingCmds.delete(cmdId);
        reject(new Error(`Live action '${String(action.name ?? 'unknown')}' timed out after ${timeoutMs}ms`));
      }, Math.max(500, timeoutMs));

      this.pendingCmds.set(cmdId, {
        resolve: (res) => resolve(res as ComputerObservation & Record<string, any>),
        reject,
        timer,
      });

      try {
        this.ws.send(JSON.stringify({ type: 'cmd', cmdId, action }));
      } catch (err: any) {
        this.pendingCmds.delete(cmdId);
        clearTimeout(timer);
        reject(new Error(`Socket send failed: ${err?.message ?? err}`));
      }
    });
  }

  private safeSend(obj: Record<string, unknown>): void {
    if (this.disposed) return;
    try {
      this.ws.send(JSON.stringify(obj));
    } catch {
      // Ignore send errors on closing socket
    }
  }
}

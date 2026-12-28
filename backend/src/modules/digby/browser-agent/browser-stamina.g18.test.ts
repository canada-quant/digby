/**
 * Phase 4A (G18) — Attended Browser Stamina (6 → 16 steps), Unattended Safety
 * Ceiling, Stop-at-Confirm Errand Handoff, and Stage-Timing Telemetry.
 */

jest.mock('../../../utils/logger', () => ({
  __esModule: true,
  default: { info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() },
}));

const mockGlmChat = jest.fn();
jest.mock('./glm-client', () => ({
  __esModule: true,
  glmChat: (...a: any[]) => mockGlmChat(...a),
  glmConfigured: () => true,
  stripThink: (s: string | null | undefined) => s || '',
}));

const mockSelectBrowserDriver = jest.fn();
const mockSelectLocalFallback = jest.fn();
jest.mock('./router', () => ({
  __esModule: true,
  selectBrowserDriver: (...a: any[]) => mockSelectBrowserDriver(...a),
  selectLocalFallbackDriver: (...a: any[]) => mockSelectLocalFallback(...a),
  freshLocalBrowserStatus: jest.fn(async (_id: string, fb: string) => fb),
}));

// Keep tool-executor keyless & hermetic when verifying ToolCache wiring.
jest.mock('../../../config/database', () => ({ __esModule: true, default: {} }));
jest.mock('../upload.controller', () => ({ __esModule: true, loadAttachment: jest.fn(async () => null) }));
jest.mock('../mcp-search', () => ({
  __esModule: true,
  callMcpTool: jest.fn(async () => null),
  webToolsDegraded: jest.fn(() => false),
}));
jest.mock('../coding/web-pipe', () => ({ __esModule: true, runWebPipe: jest.fn() }));
jest.mock('../coding/youtube-pipe', () => ({ __esModule: true, runYoutubePipe: jest.fn() }));

import {
  BROWSER_TASK_ATTENDED_DEADLINE_MS,
  BROWSER_TASK_ATTENDED_MAX_STEPS,
  BROWSER_TASK_UNATTENDED_DEADLINE_MS,
  BROWSER_TASK_UNATTENDED_MAX_STEPS,
  buildStopAtConfirmHandoff,
  detectFinalConfirmAction,
  resolveBrowserTaskBudget,
} from './browser-budget';
import { runBrowserAgentSession } from './glm-loop';
import { formatBrowserTaskToolResult, TOOL_DEFINITIONS, ToolCache } from '../tool-executor';
import { __setControlStoreForTests, memoryControlStore } from './run-control';

const toolTurn = (id: string, name: string, args: any, content = '') => ({
  content,
  tool_calls: [{ id, function: { name, arguments: JSON.stringify(args) } }],
});

const delay = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

function mkInteractiveDriver(opts: {
  kind?: 'desktop' | 'hosted' | 'local';
  actionDelayMs?: number;
  url?: string;
} = {}) {
  const kind = opts.kind ?? 'desktop';
  const executed: any[] = [];
  let currentUrl = opts.url ?? 'https://grocery.example.test/';
  const driver = {
    kind,
    isAvailable: jest.fn(async () => true),
    execute: jest.fn(async (action: any) => {
      if (opts.actionDelayMs) await delay(opts.actionDelayMs);
      executed.push(action);
      if (action.url) currentUrl = action.url;
      return {
        ok: true,
        driver: kind,
        action: action.name,
        url: currentUrl,
        content: `Rendered ${currentUrl} after ${action.name}`,
      };
    }),
    liveView: jest.fn(async () => ({
      screenshotBase64: 'LIVE_FRAME_B64',
      mime: 'image/jpeg',
      url: currentUrl,
    })),
    takeoverCapable: () => kind === 'desktop' || kind === 'hosted',
    credentialFillCapable: () => kind === 'hosted',
    setBanner: jest.fn(async () => {}),
    close: jest.fn(async () => {}),
  };
  return { driver, executed, setUrl: (u: string) => { currentUrl = u; } };
}

beforeEach(() => {
  jest.clearAllMocks();
  mockGlmChat.mockReset();
  mockSelectBrowserDriver.mockReset();
  mockSelectLocalFallback.mockResolvedValue(null);
  __setControlStoreForTests(memoryControlStore());
});

afterAll(() => {
  __setControlStoreForTests(null);
});

describe('resolveBrowserTaskBudget (G18)', () => {
  it('defaults human-attended interactive runs to 16 steps / 240s', () => {
    expect(resolveBrowserTaskBudget()).toEqual({
      maxSteps: 16,
      deadlineMs: 240_000,
      attended: true,
    });
    expect(resolveBrowserTaskBudget({ machineTriggered: false })).toEqual({
      maxSteps: BROWSER_TASK_ATTENDED_MAX_STEPS,
      deadlineMs: BROWSER_TASK_ATTENDED_DEADLINE_MS,
      attended: true,
    });
  });

  it('honors attended requestedMaxSteps within [1, 16] and clamps out-of-range values', () => {
    expect(resolveBrowserTaskBudget({ machineTriggered: false, requestedMaxSteps: 10 })).toEqual({
      maxSteps: 10,
      deadlineMs: 240_000,
      attended: true,
    });
    expect(resolveBrowserTaskBudget({ machineTriggered: false, requestedMaxSteps: 1 })).toEqual({
      maxSteps: 1,
      deadlineMs: 240_000,
      attended: true,
    });
    expect(resolveBrowserTaskBudget({ machineTriggered: false, requestedMaxSteps: 16 })).toEqual({
      maxSteps: 16,
      deadlineMs: 240_000,
      attended: true,
    });
    // Clamp > 16 to 16
    expect(resolveBrowserTaskBudget({ machineTriggered: false, requestedMaxSteps: 25 })).toEqual({
      maxSteps: 16,
      deadlineMs: 240_000,
      attended: true,
    });
    // Clamp <= 0 to 1, floor fractional steps, ignore non-finite values
    expect(resolveBrowserTaskBudget({ machineTriggered: false, requestedMaxSteps: 0 }).maxSteps).toBe(1);
    expect(resolveBrowserTaskBudget({ machineTriggered: false, requestedMaxSteps: -5 }).maxSteps).toBe(1);
    expect(resolveBrowserTaskBudget({ machineTriggered: false, requestedMaxSteps: 11.8 }).maxSteps).toBe(11);
    expect(resolveBrowserTaskBudget({ machineTriggered: false, requestedMaxSteps: Number.NaN }).maxSteps).toBe(16);
    expect(resolveBrowserTaskBudget({ machineTriggered: false, requestedMaxSteps: null }).maxSteps).toBe(16);
  });

  it('strictly caps unattended / machine-triggered runs at 8 steps / 120s even when caller requests 16', () => {
    expect(resolveBrowserTaskBudget({ machineTriggered: true })).toEqual({
      maxSteps: BROWSER_TASK_UNATTENDED_MAX_STEPS,
      deadlineMs: BROWSER_TASK_UNATTENDED_DEADLINE_MS,
      attended: false,
    });
    expect(resolveBrowserTaskBudget({ machineTriggered: true, requestedMaxSteps: 16 })).toEqual({
      maxSteps: 8,
      deadlineMs: 120_000,
      attended: false,
    });
    expect(resolveBrowserTaskBudget({ machineTriggered: true, requestedMaxSteps: 50 })).toEqual({
      maxSteps: 8,
      deadlineMs: 120_000,
      attended: false,
    });
    // Stricter request below 8 is honored
    expect(resolveBrowserTaskBudget({ machineTriggered: true, requestedMaxSteps: 4 })).toEqual({
      maxSteps: 4,
      deadlineMs: 120_000,
      attended: false,
    });
  });
});

describe('detectFinalConfirmAction — stop-at-confirm pre-flight guard (G18)', () => {
  it.each([
    [{ name: 'click' as const, selector: 'button:has-text("Place order")' }, 'payment'],
    [{ name: 'click' as const, selector: 'text=Pay' }, 'payment'],
    [{ name: 'click' as const, selector: 'text=Pay $48.20' }, 'payment'],
    [{ name: 'click' as const, selector: '#pay-now-btn' }, 'payment'],
    [{ name: 'click' as const, element: 'Complete purchase', ref: 'e18' }, 'payment'],
    [{ name: 'click' as const, selector: 'button:has-text("Confirm & pay")' }, 'payment'],
    [{ name: 'click' as const, selector: 'button:has-text("Submit order")' }, 'payment'],
    [{ name: 'click' as const, selector: 'button:has-text("Confirm booking")' }, 'booking_confirm'],
    [{ name: 'click' as const, selector: '#confirm_reservation' }, 'booking_confirm'],
    [{ name: 'click' as const, selector: 'button:has-text("Complete reservation")' }, 'booking_confirm'],
    [{ name: 'click' as const, selector: 'button:has-text("Reserve now")' }, 'booking_confirm'],
    [{ name: 'click' as const, selector: 'input[type="submit"][value="Pay"]' }, 'payment'],
    [{ name: 'click' as const, selector: 'input[name="checkout_btn"][value="Pay"]' }, 'payment'],
    [{ name: 'click' as const, selector: 'role=button[name="Pay"]' }, 'payment'],
    [{ name: 'click' as const, selector: 'button:has-text("Pay & place order")' }, 'payment'],
    [{ name: 'click' as const, selector: 'button:has-text("Delete account")' }, 'irreversible_account'],
    [{ name: 'click' as const, selector: '[data-testid="cancel-subscription"]' }, 'irreversible_account'],
    [{ name: 'click' as const, ref: 'e9', reasoning: 'Click Place order to finalize' }, 'payment'],
  ])('blocks final confirmation click %j (%s)', (action, expectedCategory) => {
    const match = detectFinalConfirmAction(action);
    expect(match).not.toBeNull();
    expect(match?.blocked).toBe(true);
    expect(match?.category).toBe(expectedCategory);
  });

  it.each([
    { name: 'click' as const, selector: 'button:has-text("Add to cart")' },
    { name: 'click' as const, selector: 'button:has-text("Proceed to checkout")' },
    { name: 'click' as const, selector: 'button:has-text("Continue to payment")' },
    { name: 'click' as const, selector: 'button:has-text("Review order")' },
    { name: 'click' as const, selector: 'button:has-text("Payment method")' },
    { name: 'click' as const, selector: 'button:has-text("Find a table")' },
    { name: 'click' as const, selector: 'button:has-text("7:30 PM")' },
    { name: 'click' as const, selector: 'button[type=submit]' },
    { name: 'click' as const, selector: '[data-name="pay"][aria-label="Continue"]' },
    { name: 'click' as const, ref: 'e5' },
    { name: 'click' as const, ref: 'e8', reasoning: 'Proceed to checkout review screen before placing order' },
    { name: 'navigate' as const, url: 'https://shop.example.test/place-order' },
    { name: 'type' as const, selector: '#search', text: 'place order status', submit: true },
  ])('allows intermediate / non-final browser action %j', (action) => {
    expect(detectFinalConfirmAction(action)).toBeNull();
  });

  it('builds a clean deterministic fallback handoff with live URL', () => {
    const msg = buildStopAtConfirmHandoff({
      label: 'Place order',
      category: 'payment',
      url: 'https://grocery.example.test/checkout/review',
    });
    expect(msg).toContain('Place order');
    expect(msg).toContain('https://grocery.example.test/checkout/review');
    expect(msg).toContain('final payment / order placement');
  });
});

describe('glm-loop — attended stamina (>6 steps), stage timing telemetry, and stop-at-confirm (G18)', () => {
  it('executes a 10-step attended errand cleanly, records per-stage timing breakdown, and keeps user-facing output clean', async () => {
    const { driver, executed } = mkInteractiveDriver({ kind: 'desktop', actionDelayMs: 5 });
    mockSelectBrowserDriver.mockImplementation(async () => {
      await delay(5);
      return { driver, kind: 'desktop', reason: 'driving your Digby sidebar browser' };
    });

    const turns = [
      toolTurn('s1', 'navigate', { url: 'https://grocery.example.test/' }),
      toolTurn('s2', 'type', { selector: '#search', text: 'organic milk', submit: true }),
      toolTurn('s3', 'get_content', { format: 'snapshot' }),
      toolTurn('s4', 'click', { selector: 'button:has-text("Add to cart")' }),
      toolTurn('s5', 'type', { selector: '#search', text: 'sourdough bread', submit: true }),
      toolTurn('s6', 'click', { selector: 'button:has-text("Add to cart")' }),
      toolTurn('s7', 'click', { selector: 'a:has-text("View cart")' }),
      toolTurn('s8', 'click', { selector: 'button:has-text("Proceed to checkout")' }),
      toolTurn('s9', 'get_content', { format: 'text' }),
      toolTurn('s10', 'done', {
        message:
          'Ready for your confirmation at https://grocery.example.test/checkout/review.\n' +
          'Cart: Organic Milk (1), Sourdough Bread (1) — Total: $14.98.\n' +
          'I stopped before clicking "Place order" so you can review and finish checkout.',
      }),
    ];

    const callsSeen: Array<{ stepIdx: number; hasTools: boolean; sysPrompt: string }> = [];
    mockGlmChat.mockImplementation(async (opts: any) => {
      await delay(5);
      callsSeen.push({
        stepIdx: callsSeen.length,
        hasTools: Array.isArray(opts.tools) && opts.tools.length > 0,
        sysPrompt: String(opts.messages[0]?.content ?? ''),
      });
      return turns.shift()!;
    });

    const result = await runBrowserAgentSession({
      userId: 'u1',
      chatId: 'c1',
      sessionKey: 'user:u1',
      message: 'Add organic milk and sourdough bread to my cart and take me to checkout review',
      maxSteps: 16,
      deadlineMs: 240_000,
      liveView: false,
      sendEvent: () => {},
    });

    // Ran all 10 steps (>6!) without premature tool drop
    expect(result.steps).toBe(10);
    expect(executed).toHaveLength(9);
    expect(callsSeen).toHaveLength(10);
    expect(callsSeen.every((c) => c.hasTools)).toBe(true);

    // System prompt carries explicit multi-step stop-at-confirm guidance
    expect(callsSeen[0].sysPrompt).toContain('HARD STOP AT FINAL CONFIRMATION');
    expect(callsSeen[0].sysPrompt).toContain('Place order');
    expect(callsSeen[0].sysPrompt).toContain('Confirm booking');
    expect(callsSeen[0].sysPrompt).toContain('Delete account');

    // Structured stage-timing telemetry recorded accurately
    expect(result.stageTiming).toBeDefined();
    expect(result.stageTiming!.totalSteps).toBe(10);
    expect(result.stageTiming!.stopReason).toBe('done');
    expect(result.stageTiming!.connectMs).toBeGreaterThanOrEqual(4);
    expect(result.stageTiming!.modelMs).toBeGreaterThanOrEqual(30);
    expect(result.stageTiming!.actionMs).toBeGreaterThanOrEqual(30);

    // Tool-result formatter stays clean — never dumps stageTiming keys into user-facing text
    const formatted = formatBrowserTaskToolResult(result);
    expect(formatted).toContain('Ready for your confirmation');
    expect(formatted).not.toContain('connectMs');
    expect(formatted).not.toContain('modelMs');
    expect(formatted).not.toContain('actionMs');
    expect(formatted).not.toContain('stageTiming');
  });

  it('enforces the unattended 8-step hard ceiling even if called with maxSteps=16 and machineTriggered=true', async () => {
    const { driver } = mkInteractiveDriver({ kind: 'hosted' });
    mockSelectBrowserDriver.mockResolvedValue({ driver, kind: 'hosted', reason: 'hosted' });

    const toolsOfferedPerTurn: boolean[] = [];
    mockGlmChat.mockImplementation(async (opts: any) => {
      const hasTools = Array.isArray(opts.tools) && opts.tools.length > 0;
      toolsOfferedPerTurn.push(hasTools);
      if (!hasTools) {
        return { content: 'Wrapped up at step 8 limit with current findings.' };
      }
      return toolTurn(`t${toolsOfferedPerTurn.length}`, 'get_content', { format: 'text' });
    });

    const result = await runBrowserAgentSession({
      userId: 'u1',
      chatId: null,
      sessionKey: 'chat:sched-1',
      message: 'check dashboard status',
      machineTriggered: true,
      maxSteps: 16,
      deadlineMs: 240_000,
      liveView: false,
      sendEvent: () => {},
    });

    // 7 tool turns + 1 forced no-tools final turn = 8 turns max
    expect(toolsOfferedPerTurn).toEqual([true, true, true, true, true, true, true, false]);
    expect(result.steps).toBe(7);
    expect(result.stageTiming?.totalSteps).toBe(7);
    expect(result.stageTiming?.stopReason).toBe('max_steps');
  });

  it('halts cleanly BEFORE clicking a final payment button, captures live view, and returns confirm_handoff', async () => {
    const { driver, executed, setUrl } = mkInteractiveDriver({
      kind: 'desktop',
      url: 'https://grocery.example.test/checkout/review',
    });
    mockSelectBrowserDriver.mockResolvedValue({ driver, kind: 'desktop', reason: 'sidebar' });

    const seenMessages: any[] = [];
    mockGlmChat
      .mockImplementationOnce(async () => {
        setUrl('https://grocery.example.test/checkout/review');
        return toolTurn('c1', 'get_content', { format: 'snapshot' });
      })
      .mockImplementationOnce(async () =>
        toolTurn('c2', 'click', { selector: 'button:has-text("Place order")', reasoning: 'Click Place order' }),
      )
      .mockImplementationOnce(async (opts: any) => {
        seenMessages.push(...opts.messages);
        return toolTurn('c3', 'done', {
          message:
            'Stopped on https://grocery.example.test/checkout/review before clicking "Place order". ' +
            'Items: 2x Coffee Beans ($36.00). Please review and click "Place order" in the sidebar.',
        });
      });

    const events: Array<{ t: string; d: any }> = [];
    const result = await runBrowserAgentSession({
      userId: 'u1',
      chatId: 'c1',
      sessionKey: 'user:u1',
      message: 'order my usual coffee beans',
      maxSteps: 16,
      deadlineMs: 240_000,
      sendEvent: (t, d) => events.push({ t, d }),
    });

    // Only get_content executed — Place order NEVER reached driver.execute!
    expect(executed.map((a) => a.name)).toEqual(['get_content']);
    expect(driver.liveView).toHaveBeenCalled();

    // Tool result told the model why it stopped and to hand off with live URL
    const blockedToolMsg = seenMessages.find((m) => m.role === 'tool' && m.tool_call_id === 'c2');
    expect(blockedToolMsg?.content).toContain('STOPPED_AT_CONFIRM');
    expect(blockedToolMsg?.content).toContain('https://grocery.example.test/checkout/review');

    // Progress + observation surfaced transparently without firing a state-changing confirm execute
    expect(events.some((e) => e.t === 'progress' && String(e.d?.message).includes('Paused before "Place order"'))).toBe(true);
    expect(events.some((e) => e.t === 'confirm')).toBe(false);

    expect(result.finalResponse).toContain('https://grocery.example.test/checkout/review');
    expect(result.stageTiming?.stopReason).toBe('confirm_handoff');
  });

  it('force-terminates with a deterministic handoff if the model retries clicking a final booking confirmation button', async () => {
    const { driver, executed } = mkInteractiveDriver({
      kind: 'hosted',
      url: 'https://dining.example.test/reserve/confirm',
    });
    mockSelectBrowserDriver.mockResolvedValue({ driver, kind: 'hosted', reason: 'hosted' });

    mockGlmChat
      .mockResolvedValueOnce(toolTurn('c1', 'navigate', { url: 'https://dining.example.test/reserve/confirm' }))
      .mockResolvedValueOnce(toolTurn('c2', 'click', { selector: 'button:has-text("Confirm booking")' }))
      .mockResolvedValueOnce(toolTurn('c3', 'click', { selector: 'button:has-text("Confirm booking")' }));

    const result = await runBrowserAgentSession({
      userId: 'u1',
      chatId: 'c1',
      sessionKey: 'chat:c1',
      message: 'book table for 2 at 7:30pm',
      maxSteps: 16,
      deadlineMs: 240_000,
      liveView: false,
      sendEvent: () => {},
    });

    // Navigate ran; neither Confirm booking click executed
    expect(executed.map((a) => a.name)).toEqual(['navigate']);
    expect(mockGlmChat).toHaveBeenCalledTimes(3); // terminated on 2nd strike without wrap-up
    expect(result.stageTiming?.stopReason).toBe('confirm_handoff');
    expect(result.finalResponse).toContain('Confirm booking');
    expect(result.finalResponse).toContain('https://dining.example.test/reserve/confirm');
  });

  it('blocks a reworded state-changing action on a subsequent turn once parked at a confirm screen', async () => {
    const { driver, executed } = mkInteractiveDriver({
      kind: 'hosted',
      url: 'https://shop.example.test/checkout/confirm',
    });
    mockSelectBrowserDriver.mockResolvedValue({ driver, kind: 'hosted', reason: 'hosted' });

    mockGlmChat
      .mockResolvedValueOnce(toolTurn('c1', 'navigate', { url: 'https://shop.example.test/checkout/confirm' }))
      .mockResolvedValueOnce(toolTurn('c2', 'click', { selector: 'button:has-text("Place order")', reasoning: 'Submit order' }))
      // Next turn attempts to bypass the label detector with a neutral selector/label.
      .mockResolvedValueOnce(toolTurn('c3', 'click', { selector: '#primary-cta', element: 'Continue', reasoning: 'Proceed' }));

    const result = await runBrowserAgentSession({
      userId: 'u1',
      chatId: 'c1',
      sessionKey: 'chat:c1',
      message: 'buy the item in my cart',
      maxSteps: 16,
      deadlineMs: 240_000,
      liveView: false,
      sendEvent: () => {},
    });

    // Only navigate ran; neither the original confirm click nor the reworded bypass click executed.
    expect(executed.map((a) => a.name)).toEqual(['navigate']);
    expect(mockGlmChat).toHaveBeenCalledTimes(3);
    expect(result.stageTiming?.stopReason).toBe('confirm_handoff');
    expect(result.finalResponse).toContain('Place order');
    expect(result.finalResponse).toContain('https://shop.example.test/checkout/confirm');
  });

  it('preserves CAPTCHA refusal instructions in hosted, local, and cloud system prompts', async () => {
    for (const kind of ['hosted', 'local', 'cloud'] as const) {
      mockGlmChat.mockReset();
      const { driver } = mkInteractiveDriver({ kind: kind === 'cloud' ? 'local' : kind });
      const d = kind === 'cloud' ? { ...driver, kind: 'cloud', takeoverCapable: () => false, credentialFillCapable: () => false } : driver;
      mockSelectBrowserDriver.mockResolvedValue({ driver: d, kind, reason: kind });
      let sysPrompt = '';
      mockGlmChat.mockImplementationOnce(async (opts: any) => {
        sysPrompt = String(opts.messages[0]?.content ?? '');
        return toolTurn('c1', 'done', { message: 'ok' });
      });
      await runBrowserAgentSession({
        userId: 'u1',
        chatId: 'c1',
        message: 'check page',
        liveView: false,
        sendEvent: () => {},
      });
      expect(sysPrompt).toContain('CAPTCHA / human-verification challenge');
      expect(sysPrompt).toContain('never attempt to bypass or solve it');
      expect(sysPrompt).toContain('HARD STOP AT FINAL CONFIRMATION');
    }
  });
});

describe('tool-executor browser_task budget wiring (G18)', () => {
  it('exposes optional maxSteps on the browser_task tool schema', () => {
    const def = TOOL_DEFINITIONS.find((t: any) => t.function?.name === 'browser_task');
    expect(def).toBeDefined();
    expect((def as any).function.parameters.properties.maxSteps).toMatchObject({ type: 'number' });
  });

  it('passes attended 16 steps / 240s by default, honors [1,16], and strictly caps machineTriggered runs at 8 / 120s', async () => {
    const { driver } = mkInteractiveDriver({ kind: 'hosted' });
    mockSelectBrowserDriver.mockResolvedValue({ driver, kind: 'hosted', reason: 'hosted' });

    const seenBudgets: Array<{ steps: number; deadline: number | null; machine: boolean }> = [];
    const runWithCache = async (machineTriggered: boolean, args: Record<string, any>) => {
      mockGlmChat.mockReset();
      let turnsOfferedTools = 0;
      mockGlmChat.mockImplementation(async (opts: any) => {
        if (Array.isArray(opts.tools) && opts.tools.length > 0) turnsOfferedTools++;
        return toolTurn(`d-${turnsOfferedTools}`, 'done', { message: 'ok' });
      });
      const cache = new ToolCache('u1', 'c1');
      if (machineTriggered) cache.setRunContext({ machineTriggered: true, lane: 'schedule' });
      const spy = jest.spyOn(require('./glm-loop'), 'runBrowserAgentSession');
      await cache.getOrExecute('browser_task', { task: `errand ${seenBudgets.length}`, ...args });
      const callArg = spy.mock.calls[0]?.[0] as any;
      spy.mockRestore();
      seenBudgets.push({
        steps: callArg.maxSteps,
        deadline: callArg.deadlineMs ?? null,
        machine: callArg.machineTriggered === true,
      });
    };

    await runWithCache(false, {});
    await runWithCache(false, { maxSteps: 10 });
    await runWithCache(false, { maxSteps: 25 });
    await runWithCache(true, {});
    await runWithCache(true, { maxSteps: 16 });

    expect(seenBudgets).toEqual([
      { steps: 16, deadline: 240_000, machine: false },
      { steps: 10, deadline: 240_000, machine: false },
      { steps: 16, deadline: 240_000, machine: false },
      { steps: 8, deadline: 120_000, machine: true },
      { steps: 8, deadline: 120_000, machine: true },
    ]);
  });
});

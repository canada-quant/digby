/**
 * Ticket 99f301f6 (2026-12-07) — the stuck-click breakout replay suite.
 *
 * The incident (chat c3339e77, Digby warn f17e7720, 17:25:22Z — the third
 * surface of the thumbs-down triage): the Desktop sidebar form-fill nudged
 * click [636,519] at step 5 and NEVER broke out. The model re-issued the
 * identical action after every refusal, the loop re-refused + re-nudged it
 * (free up to MAX_FREE_NUDGES, then paid) until the full 17-step budget was
 * exhausted, and the sidebar form never filled — no stuck report surfaced.
 * The write-path watchdog could not catch the class: no-op CLICKS are
 * advisory-only (cu-diag fix #2 (b)) and refused actions are never
 * dispatched, so no strike chain ever formed.
 *
 * The fix: nudges are counted PER action signature; at
 * STUCK_SIGNATURE_NUDGE_LIMIT (3) the loop terminates with a loud stuck-step
 * report (the write-path watchdog's termination idiom) instead of re-nudging
 * to the step cap, and the SECOND nudge of the same signature escalates its
 * refusal text with the diversification menu and the stake.
 *
 * Mock topology = computer-loop.harness.cu-diag.test.ts (real driver + loop
 * between mocked edges).
 */

import * as fs from "fs";
import * as path from "path";

jest.mock("../../../utils/logger", () => ({
  __esModule: true,
  default: { info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() },
}));
jest.mock("../imessage/imessage.service", () => ({
  listAgents: jest.fn(),
  agentDisplayName: (a: any) => a?.label || a?.deviceName || "Mac",
  isOnline: jest.fn(),
}));
jest.mock("../imessage/agent-link", () => ({
  agentBroker: { dispatch: jest.fn() },
}));
jest.mock("./vision-client", () => ({
  visionChat: jest.fn(),
  visionConfigured: jest.fn(() => true),
}));
jest.mock("./use-lock", () => ({
  acquireComputerUseLock: jest.fn(),
  releaseComputerUseLock: jest.fn(),
  LOCK_TTL_MARGIN_MS: 120_000,
}));

import logger from "../../../utils/logger";
import { runComputerAgentSession } from "./computer-loop";
import { agentBroker } from "../imessage/agent-link";
import { listAgents, isOnline } from "../imessage/imessage.service";
import { visionChat, visionConfigured } from "./vision-client";
import { acquireComputerUseLock } from "./use-lock";

const mockListAgents = listAgents as jest.Mock;
const mockIsOnline = isOnline as jest.Mock;
const mockDispatch = agentBroker.dispatch as jest.Mock;
const mockVisionChat = visionChat as jest.Mock;
const mockVisionConfigured = visionConfigured as jest.Mock;
const mockAcquireLock = acquireComputerUseLock as jest.Mock;
const mockWarn = (logger as any).warn as jest.Mock;

const agentRow = (over: Record<string, unknown> = {}) => ({
  id: "agent-1",
  userId: "user-1",
  label: "MacBook Pro",
  deviceId: "device-1",
  isDefault: true,
  agentVersion: "0.6.3",
  lastSeenAt: new Date(),
  ...over,
});

// Fake (undecodable) content-rich frame — graded by the bpp fallback exactly
// like the cu-diag suite (≈0.18 bpp ⇒ readable, so the advisory no-change
// path runs and never the degenerate-frame one).
const RICH_A = {
  ok: true,
  screenshotBase64: "RnJhbWUx".repeat(46000),
  imageWidth: 1568,
  imageHeight: 980,
  screenWidth: 1512,
  screenHeight: 982,
};
const OK = { ok: true };

const baseInput = () => ({
  userId: "user-1",
  chatId: null,
  message: "Fill the sidebar destination form",
  sendEvent: jest.fn(),
});

const fnCall = (name: string, args: Record<string, unknown>, callId = `call_${Math.random().toString(36).slice(2, 8)}`) =>
  ({ callId, name, arguments: JSON.stringify(args) });

/** The incident's exact fixation: always click [636,519]. */
const stuckClick = () => ({ functionCalls: [fnCall("click", { x: 636, y: 519 })], text: "" });

const fedOutputs = (): any[] =>
  (mockVisionChat.mock.calls.at(-1)?.[0]?.input as any[])
    .filter((i: any) => i?.type === "function_call_output")
    .map((i: any) => JSON.parse(i.output));

const progressMessages = (input: ReturnType<typeof baseInput>): string[] =>
  input.sendEvent.mock.calls.filter((c: any[]) => c[0] === "progress").map((c: any[]) => c[1]?.message || "");

const dispatchedMethods = () => mockDispatch.mock.calls.map((c) => c[1]);

const warns = (): string[] => mockWarn.mock.calls.map((c) => String(c[0]));

const ENV_KEYS = [
  "COMPUTER_CLICK_STRIKES_LEGACY",
  "COMPUTER_DEGENERATION_GUARD_LEGACY",
  "COMPUTER_STUCK_BREAKOUT_DISABLED",
];

beforeEach(() => {
  jest.clearAllMocks();
  // clearAllMocks keeps queued mockResolvedValueOnce values — drain them.
  mockVisionChat.mockReset();
  mockDispatch.mockReset();
  for (const k of ENV_KEYS) delete process.env[k];
  mockVisionConfigured.mockReturnValue(true);
  mockIsOnline.mockReturnValue(true);
  mockListAgents.mockResolvedValue([agentRow()]);
  mockAcquireLock.mockResolvedValue("lock-token-1");
});
afterAll(() => { for (const k of ENV_KEYS) delete process.env[k]; });

describe("stuck-click breakout (ticket 99f301f6)", () => {
  it("REPLAY f17e7720: a model that always re-issues click [636,519] ends with a stuck-step report well BEFORE the 17-step budget burns", async () => {
    // Identical frames after every dispatched click: the incident shape —
    // advisory no-change (clicks never strike), no watchdog abort, only the
    // degeneration guard seeing the repeat.
    mockDispatch.mockResolvedValue(RICH_A);
    for (let i = 0; i < 20; i++) mockVisionChat.mockResolvedValueOnce(stuckClick()); // far more than the budget
    const input = baseInput();
    const r = await runComputerAgentSession({ ...input, maxSteps: 17 });

    // The breakout: a LOUD stuck report, not a wrap-up mumble.
    expect(r.finalResponse).toContain("Computer use stopped:");
    expect(r.finalResponse).toContain("repeated action");
    expect(r.finalResponse).toContain("click");
    expect(r.finalResponse).toContain("[636,519"); // the exact incident coordinates
    expect(r.finalResponse).toContain("step 7 of 17"); // stopped with budget left, not at the cap
    expect(r.finalResponse).toContain("refusedRepeats=3"); // the counters carry the escalation fact
    expect(r.finalResponse).toContain("re-locate the target"); // the diversification guidance

    // Budget math: 9 model turns (3 rounds of click,click,click), the first
    // two nudges free, the third is the breakout — 7 steps of 17, 6 dispatched
    // clicks (2 per round; every refused re-issue never reached the device).
    expect(r.steps).toBe(7);
    expect(dispatchedMethods().filter((m) => m === "computer_click")).toHaveLength(6);
    expect(r.harness?.refusedRepeats).toBe(3);
    // No wrap-up call after the termination (finalText is already set).
    expect(mockVisionChat).toHaveBeenCalledTimes(9);

    // The escalation ladder fed back to the model: nudge 1 historical, nudge 2
    // escalated with the stake, nudge 3 the terminal refusal.
    const refusals = fedOutputs().filter((o) => o.ok === false);
    expect(refusals).toHaveLength(3);
    expect(refusals[0].error).toContain("repeated the identical action 3 times");
    expect(refusals[1].error).toContain("AGAIN after being told to stop");
    expect(refusals[1].error).toContain("will STOP the task");
    expect(refusals[2].error).toContain("Task stopping");

    expect(progressMessages(input).some((m) => m.includes("Stuck-step breakout"))).toBe(true);
    expect(warns().some((w) => w.includes("stuck-step breakout"))).toBe(true);
    expect(warns().some((w) => w.includes("99f301f6"))).toBe(true);
  });

  it("diversification is rewarded: nudges on DIFFERENT signatures never hit the breakout (the per-signature count is what fires)", async () => {
    mockDispatch.mockResolvedValue(RICH_A);
    mockVisionChat
      .mockResolvedValueOnce({ functionCalls: [fnCall("click", { x: 100, y: 100 })], text: "" })
      .mockResolvedValueOnce({ functionCalls: [fnCall("click", { x: 100, y: 100 })], text: "" })
      .mockResolvedValueOnce({ functionCalls: [fnCall("click", { x: 100, y: 100 })], text: "" }) // nudge on sig A
      .mockResolvedValueOnce({ functionCalls: [fnCall("click", { x: 200, y: 200 })], text: "" })
      .mockResolvedValueOnce({ functionCalls: [fnCall("click", { x: 200, y: 200 })], text: "" })
      .mockResolvedValueOnce({ functionCalls: [fnCall("click", { x: 200, y: 200 })], text: "" }) // nudge on sig B
      .mockResolvedValueOnce({ functionCalls: [fnCall("click", { x: 300, y: 300 })], text: "" })
      .mockResolvedValueOnce({ functionCalls: [fnCall("click", { x: 300, y: 300 })], text: "" })
      .mockResolvedValueOnce({ functionCalls: [fnCall("click", { x: 300, y: 300 })], text: "" }) // nudge on sig C
      .mockResolvedValueOnce({ functionCalls: [fnCall("done", { message: "diversified and finished." })], text: "" });
    const r = await runComputerAgentSession({ ...baseInput(), maxSteps: 17 });
    expect(r.finalResponse).toBe("diversified and finished.");
    expect(r.harness?.refusedRepeats).toBe(3); // three nudges happened —
    expect(warns().some((w) => w.includes("stuck-step breakout"))).toBe(false); // but never a breakout: each was obeyed
  });

  it("the breakout fires at the THIRD nudge, not the second: two nudges + recovery completes normally with the escalated warning fed", async () => {
    mockDispatch.mockResolvedValue(RICH_A);
    for (let i = 0; i < 6; i++) mockVisionChat.mockResolvedValueOnce(stuckClick()); // two full nudge rounds
    mockVisionChat.mockResolvedValueOnce({ functionCalls: [fnCall("done", { message: "recovered after escalation." })], text: "" });
    const r = await runComputerAgentSession({ ...baseInput(), maxSteps: 17 });
    expect(r.finalResponse).toBe("recovered after escalation.");
    expect(r.harness?.refusedRepeats).toBe(2);
    const refusals = fedOutputs().filter((o) => o.ok === false);
    expect(refusals).toHaveLength(2);
    expect(refusals[1].error).toContain("AGAIN after being told to stop");
    expect(warns().some((w) => w.includes("stuck-step breakout"))).toBe(false);
  });

  it("kill switch COMPUTER_STUCK_BREAKOUT_DISABLED=1 restores the pre-fix behavior: no breakout, the budget burns to the wrap-up", async () => {
    process.env.COMPUTER_STUCK_BREAKOUT_DISABLED = "1";
    mockDispatch.mockResolvedValue(RICH_A);
    for (let i = 0; i < 7; i++) mockVisionChat.mockResolvedValueOnce(stuckClick()); // model never stops re-issuing
    mockVisionChat.mockResolvedValueOnce({ functionCalls: [], text: "wrap-up: gave up clicking." }); // the forced wrap-up
    const input = baseInput();
    const r = await runComputerAgentSession({ ...input, maxSteps: 5 });
    // Pre-fix behavior: the loop runs to the step cap, then the wrap-up call
    // produces the final answer — no stuck report, no breakout.
    expect(r.finalResponse).toBe("wrap-up: gave up clicking.");
    expect(r.steps).toBe(5);
    expect(warns().some((w) => w.includes("stuck-step breakout"))).toBe(false);
    expect(progressMessages(input).some((m) => m.includes("Stuck-step breakout"))).toBe(false);
    // And the escalated nudge text never promised a stop that was not armed.
    const refusals = fedOutputs().filter((o) => o.ok === false);
    expect(refusals.every((o) => o.error.includes("repeated the identical action 3 times"))).toBe(true);
  });
});

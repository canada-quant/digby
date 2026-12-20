/**
 * AGT-6 — the grounding step and the GROUNDING seat selection.
 *
 * Pins: (1) the seat chain is the `grounding` seat when the admin assigned it,
 * else the Computer-use vision seat — literally the same chain the planner
 * uses (behaviour unchanged when unset), fail-open on a config hiccup;
 * (2) groundingChat walks that seat's provider chain; (3) the answer is
 * validated against the CURRENT element set and the image bounds;
 * (4) groundTarget never throws and builds the select_target call shape.
 */

jest.mock("../../../utils/logger", () => ({
  __esModule: true,
  default: { info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() },
}));
const mockSeatProviderChain = jest.fn();
const mockSeatCompletion = jest.fn();
jest.mock("../seat-call", () => ({
  __esModule: true,
  describeSeatError: (e: any) => String(e?.message || e),
  imageUrlPart: (m: string, d: string) => ({ type: "image_url", image_url: { url: `data:${m};base64,${d}` } }),
  providerKeyMissing: () => null,
  seatCompletion: (...a: any[]) => mockSeatCompletion(...a),
  seatProviderChain: (...a: any[]) => mockSeatProviderChain(...a),
  seatUnservableReasonFor: async () => null,
  warnSeatFailure: jest.fn(),
}));
jest.mock("../../digby/coding/coding-model", () => ({
  __esModule: true,
  roleOverrideForRun: jest.fn(async () => ""),
}));

import { groundingSeatRole, groundingSeatConfigured, groundingChat, GROUNDING_ROLE, GROUNDING_BUDGET_MS, __resetComputerVisionTimeoutLatchForTests } from "./vision-client";
import { parseGroundingAnswer, groundTarget, groundingInput, SELECT_TARGET_TOOL, GROUNDING_INSTRUCTIONS, groundingProbeImage } from "./grounding";
import { buildElementSet, normalizeAxElements } from "./elements";
import { roleOverrideForRun } from "../../digby/coding/coding-model";

const mockOverride = roleOverrideForRun as jest.Mock;

const SET = buildElementSet(
  normalizeAxElements(
    [
      { ref: "ax:1:w.0", role: "AXButton", title: "Send", frame: { x: 0, y: 0, w: 10, h: 10 }, box: { x: 10, y: 10, w: 60, h: 20 }, actions: ["AXPress"] },
      { ref: "ax:1:w.1", role: "AXButton", title: "Cancel", frame: { x: 0, y: 0, w: 10, h: 10 }, box: { x: 90, y: 10, w: 60, h: 20 }, actions: ["AXPress"] },
    ],
    { imageWidth: 400, imageHeight: 300 },
  ),
  { source: "ax", app: "Mail", imageWidth: 400, imageHeight: 300 },
)!;

const call = (args: Record<string, unknown>) => ({ functionCalls: [{ callId: "c1", name: "select_target", arguments: JSON.stringify(args) }], text: "", model: "ui-grounder" });

beforeEach(() => {
  jest.clearAllMocks();
  mockOverride.mockResolvedValue("");
  __resetComputerVisionTimeoutLatchForTests();
});

describe("grounding seat selection (with fallback)", () => {
  it("UNSET → the Computer-use vision seat (behaviour unchanged); an override → the grounding seat", async () => {
    expect(await groundingSeatRole(async () => "")).toBe("computer_vision");
    expect(await groundingSeatRole(async () => "lab:ui-tars-7b")).toBe("grounding");
    expect(await groundingSeatConfigured(async () => "lab:ui-tars-7b")).toBe(true);
    expect(await groundingSeatConfigured(async () => "")).toBe(false);
    expect(GROUNDING_ROLE).toBe("grounding");
  });

  it("fails OPEN to the vision seat when the override read throws", async () => {
    expect(await groundingSeatRole(async () => { throw new Error("db down"); })).toBe("computer_vision");
  });

  it("reads the admin OVERRIDE (never the inherited effective model) by default", async () => {
    mockOverride.mockResolvedValueOnce("lab:ui-tars-7b");
    expect(await groundingSeatRole()).toBe("grounding");
    expect(mockOverride).toHaveBeenCalledWith("grounding");
  });

  it("groundingChat walks the CHOSEN seat's chain: computer_vision when unset, grounding when assigned", async () => {
    const provider = { url: "http://x/v1/chat/completions", model: "m", label: "L", apiKey: "k" };
    mockSeatProviderChain.mockResolvedValue([provider]);
    mockSeatCompletion.mockResolvedValue({ text: "", toolCalls: [{ id: "t1", name: "select_target", arguments: '{"id":"1"}' }] });

    const a = await groundingChat({ instructions: "I", input: [] }, async () => "");
    expect(a.role).toBe("computer_vision");
    expect(mockSeatProviderChain).toHaveBeenLastCalledWith("computer_vision", "deepseek-flash", { requiresVision: true });

    const b = await groundingChat({ instructions: "I", input: [] }, async () => "lab:ui-tars-7b");
    expect(b.role).toBe("grounding");
    expect(mockSeatProviderChain).toHaveBeenLastCalledWith("grounding", "deepseek-flash", { requiresVision: true });
    expect(b.functionCalls).toEqual([{ callId: "t1", name: "select_target", arguments: '{"id":"1"}' }]);
    // A 45 s hop (vs the planner's 90 s) — per-attempt bound stays 45 s.
    expect(mockSeatCompletion.mock.calls[1][2].timeoutMs).toBeLessThanOrEqual(GROUNDING_BUDGET_MS);
  });

  it("a grounding seat with no provider names the Grounding seat in the error", async () => {
    mockSeatProviderChain.mockResolvedValue([]);
    await expect(groundingChat({ instructions: "I", input: [] }, async () => "lab:x")).rejects.toThrow(/Grounding seat unavailable/);
    await expect(groundingChat({ instructions: "I", input: [] }, async () => "")).rejects.toThrow(/Computer-use vision seat unavailable/);
  });
});

describe("parseGroundingAnswer — validated against the CURRENT list and the image", () => {
  it("an id in the list → element", () => {
    expect(parseGroundingAnswer(call({ id: "2", reason: "the Cancel button" }), SET, { width: 400, height: 300 })).toEqual({ ok: true, kind: "element", id: "2", reason: "the Cancel button", model: "ui-grounder" });
    expect(parseGroundingAnswer(call({ id: 1 }), SET, { width: 400, height: 300 })).toMatchObject({ ok: true, kind: "element", id: "1" });
  });

  it("an id NOT in the list is refused (never trusted)", () => {
    expect(parseGroundingAnswer(call({ id: "9" }), SET, { width: 400, height: 300 })).toMatchObject({ ok: false, error: expect.stringContaining("not in the current element list") });
  });

  it("a point inside the screenshot → point; outside → refused", () => {
    expect(parseGroundingAnswer(call({ x: 120.4, y: 33 }), SET, { width: 400, height: 300 })).toMatchObject({ ok: true, kind: "point", x: 120, y: 33 });
    expect(parseGroundingAnswer(call({ x: 999, y: 33 }), SET, { width: 400, height: 300 })).toMatchObject({ ok: false, error: expect.stringContaining("outside the 400×300 screenshot") });
  });

  it("not_found is an honest refusal; prose with a bare [id] is accepted; nothing usable is refused", () => {
    expect(parseGroundingAnswer(call({ not_found: true, reason: "no compose window" }), SET, { width: 400, height: 300 })).toMatchObject({ ok: false, error: expect.stringContaining("could not find the target on this screen (no compose window)") });
    expect(parseGroundingAnswer({ functionCalls: [], text: "It is [2]." }, SET, { width: 400, height: 300 })).toMatchObject({ ok: true, kind: "element", id: "2" });
    expect(parseGroundingAnswer({ functionCalls: [], text: "the blue one" }, SET, { width: 400, height: 300 })).toMatchObject({ ok: false });
  });
});

describe("groundTarget", () => {
  it("sends the select_target call shape: instructions, list + marked frame, one tool, low effort", async () => {
    const chat = jest.fn(async () => ({ ...call({ id: "1" }), role: "grounding" }));
    const r = await groundTarget({ target: "the Send button", task: "send the draft", set: SET, screenshotBase64: "QUJD", imageWidth: 400, imageHeight: 300 }, chat as any);
    expect(r).toEqual({ ok: true, kind: "element", id: "1", model: "ui-grounder", role: "grounding" });
    const opts = (chat.mock.calls[0] as any)[0];
    expect(opts.instructions).toBe(GROUNDING_INSTRUCTIONS);
    expect(opts.tools).toEqual([SELECT_TARGET_TOOL]);
    expect(opts.reasoningEffort).toBe("low");
    const parts = opts.input[0].content;
    expect(parts[0].text).toContain("Target: the Send button");
    expect(parts[0].text).toContain("Task context: send the draft");
    expect(parts[0].text).toContain('[1] button "Send"');
    expect(parts[1]).toEqual({ type: "input_image", image_url: "data:image/jpeg;base64,QUJD" });
  });

  it("never throws: a failing seat and an empty target are typed refusals", async () => {
    const boom = jest.fn(async () => { throw new Error("no provider answered"); });
    expect(await groundTarget({ target: "x", set: SET }, boom as any)).toMatchObject({ ok: false, error: expect.stringContaining("no provider answered") });
    expect(await groundTarget({ target: "  ", set: SET }, boom as any)).toMatchObject({ ok: false, error: expect.stringContaining("target is empty") });
  });

  it("without a list the request says so (the seat may still answer a point)", () => {
    const input = groundingInput({ target: "OK", set: null }) as any[];
    expect(input[0].content[0].text).toContain("No labelled element list is available");
  });

  it("the test_model_role probe image is a real JPEG", () => {
    const b64 = groundingProbeImage();
    expect(b64).toBeTruthy();
    expect(Buffer.from(b64!, "base64").subarray(0, 2).toString("hex")).toBe("ffd8");
  });
});

/**
 * AGT-6 — labelled elements through the computer loop (both platforms).
 *
 *   • a Mac frame carrying AX elements → the model gets the labelled list (its
 *     own text part), a frame with the same ids drawn on it, the element tools
 *     and one doctrine paragraph; the user gets one axStatus progress line;
 *   • click_element / press / set_value {id} → computer_ax_action with the
 *     element's ref + an identity check, then the usual fresh screenshot;
 *   • the agent refusing (unsupported action, stale element, an older agent
 *     that does not know the method) → a coordinate click at the element's
 *     box centre, SAID in the action result;
 *   • secure fields are never set by id;
 *   • target instead of id → ONE grounding call (grounding seat, else the
 *     vision seat) picks the element — or a point → a plain click;
 *   • no elements (old agent / no permission / helper missing) → the exact
 *     historical tool list and input, plus the status line;
 *   • observe-only sessions are never offered element tools and refuse them;
 *   • Windows parity: a uia_tree read in the SHIPPED agent's field names
 *     (uiaText / uiaTreeData / uiaNodeCount) reaches the model, becomes the
 *     labelled list, and click_element maps to computer_uia_invoke.
 *
 * Edges mocked exactly like computer-uia.test.ts.
 */

jest.mock("../../../utils/logger", () => ({
  __esModule: true,
  default: { info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() },
}));
jest.mock("../imessage/imessage.service", () => ({
  listAgents: jest.fn(),
  agentDisplayName: (a: any) => (a?.label || a?.deviceName || "Mac"),
  isOnline: jest.fn(),
}));
jest.mock("../imessage/agent-link", () => ({
  agentBroker: { dispatch: jest.fn() },
}));
jest.mock("./vision-client", () => ({
  // Snapshot each call's arguments AT CALL TIME — the loop keeps mutating its
  // input array after the call, so mock.calls would show the final state.
  visionChat: (...a: any[]) => {
    mockSnaps.push(JSON.parse(JSON.stringify(a[0])));
    return mockVisionInner(...a);
  },
  visionConfigured: jest.fn(() => true),
  groundingChat: jest.fn(),
  groundingSeatConfigured: jest.fn(async () => false),
}));
jest.mock("./use-lock", () => ({
  acquireComputerUseLock: jest.fn(),
  releaseComputerUseLock: jest.fn(),
  LOCK_TTL_MARGIN_MS: 120_000,
}));

import { runComputerAgentSession, COMPUTER_TOOLS, OBSERVE_ONLY_REFUSAL, ELEMENT_TOOLS, EARLIER_ELEMENT_LIST_PLACEHOLDER } from "./computer-loop";
import { acquireComputerUseLock, releaseComputerUseLock } from "./use-lock";
import { agentBroker } from "../imessage/agent-link";
import { listAgents, isOnline } from "../imessage/imessage.service";
import { visionConfigured, groundingChat, groundingSeatConfigured } from "./vision-client";
import { ELEMENT_LIST_MARKER } from "./elements";

// eslint-disable-next-line @typescript-eslint/no-var-requires
const jpeg = require("jpeg-js");

const mockListAgents = listAgents as jest.Mock;
const mockIsOnline = isOnline as jest.Mock;
const mockDispatch = agentBroker.dispatch as jest.Mock;
const mockSnaps: any[] = [];
const mockVisionInner = jest.fn();
const mockVisionChat = mockVisionInner;
const mockVisionConfigured = visionConfigured as jest.Mock;
const mockGroundingChat = groundingChat as jest.Mock;
const mockGroundingConfigured = groundingSeatConfigured as jest.Mock;
const mockAcquireLock = acquireComputerUseLock as jest.Mock;
const mockReleaseLock = releaseComputerUseLock as jest.Mock;

const macRow = (over: Record<string, unknown> = {}) => ({
  id: "agent-1", userId: "user-1", label: "MacBook Pro", deviceId: "device-1", isDefault: true,
  agentVersion: "0.9.26", lastSeenAt: new Date(), ...over,
});
const winRow = () => ({
  id: "agent-1", userId: "user-1", label: "Windows PC", deviceId: "device-1", isDefault: true,
  agentVersion: "0.9.2", platform: "windows", capabilities: ["browser", "computer"], lastSeenAt: new Date(),
});

/** A content-rich (noisy) JPEG so the readability grade calls it a real screen. */
let seed = 1;
function noisyJpeg(width = 400, height = 260): string {
  const data = Buffer.alloc(width * height * 4);
  for (let i = 0; i < width * height; i++) {
    seed = (seed * 1103515245 + 12345) & 0x7fffffff;
    const v = seed % 256;
    data[i * 4] = v;
    data[i * 4 + 1] = (v * 7) % 256;
    data[i * 4 + 2] = (v * 13) % 256;
    data[i * 4 + 3] = 255;
  }
  return Buffer.from(jpeg.encode({ data, width, height }, 60).data).toString("base64");
}

const AX_ELEMENTS = [
  { ref: "ax:4242:w.0.3", role: "AXButton", title: "Send", frame: { x: 100, y: 100, w: 60, h: 20 }, box: { x: 100, y: 100, w: 60, h: 20 }, enabled: true, actions: ["AXPress", "AXShowMenu"] },
  { ref: "ax:4242:w.0.4", role: "AXButton", title: "Cancel", frame: { x: 200, y: 100, w: 60, h: 20 }, box: { x: 200, y: 100, w: 60, h: 20 }, enabled: true, actions: ["AXPress"] },
  { ref: "ax:4242:w.0.5", role: "AXTextField", title: "To", value: "pat@example.com", frame: { x: 100, y: 40, w: 200, h: 20 }, box: { x: 100, y: 40, w: 200, h: 20 }, enabled: true, actions: ["AXConfirm"] },
  { ref: "ax:4242:w.0.6", role: "AXTextField", subrole: "AXSecureTextField", title: "Password", frame: { x: 100, y: 70, w: 200, h: 20 }, box: { x: 100, y: 70, w: 200, h: 20 }, enabled: true, actions: [] },
];

const axShot = (over: Record<string, unknown> = {}) => ({
  ok: true,
  screenshotBase64: noisyJpeg(),
  imageWidth: 400,
  imageHeight: 260,
  screenWidth: 400,
  screenHeight: 260,
  frontmostApp: "Mail",
  elements: AX_ELEMENTS,
  elementSource: "ax",
  axApp: "Mail",
  axStatus: "accessibility tree: 4 elements from Mail (4 on the captured display, 40 ms)",
  ...over,
});
const plainShot = (over: Record<string, unknown> = {}): Record<string, any> => ({
  ok: true, screenshotBase64: noisyJpeg(), imageWidth: 400, imageHeight: 260, screenWidth: 400, screenHeight: 260, frontmostApp: "Mail", ...over,
});

const fnCall = (name: string, args: Record<string, unknown>, callId = `call_${Math.random().toString(36).slice(2, 8)}`) => ({
  callId, name, arguments: JSON.stringify(args),
});
const done = (message = "Done.") => ({ functionCalls: [fnCall("done", { message })], text: "" });
const baseInput = (over: Record<string, unknown> = {}) => ({ userId: "user-1", chatId: null, message: "Send the draft", sendEvent: jest.fn(), ...over });
const toolNames = (callIdx: number) => (mockSnaps[callIdx].tools as Array<{ name: string }>).map((t) => t.name);
const lastOutput = (callIdx: number) => {
  const input = mockSnaps[callIdx].input as any[];
  const out = [...input].reverse().find((i) => i.type === "function_call_output");
  return JSON.parse(out.output);
};

beforeEach(() => {
  jest.resetAllMocks();
  mockSnaps.length = 0;
  mockVisionConfigured.mockReturnValue(true);
  mockGroundingConfigured.mockResolvedValue(false);
  mockIsOnline.mockReturnValue(true);
  mockListAgents.mockResolvedValue([macRow()]);
  mockAcquireLock.mockResolvedValue("lock-token-1");
  mockReleaseLock.mockResolvedValue(undefined);
  process.env.COMPUTER_SETTLE_MS = "0";
});
afterAll(() => {
  delete process.env.COMPUTER_SETTLE_MS;
});

describe("macOS — labelled AX elements reach the model", () => {
  it("first frame: the labelled list as its own text part, a MARKED frame, the element tools, the doctrine, one status line", async () => {
    const shot = axShot();
    mockDispatch.mockResolvedValueOnce(shot);
    mockVisionChat.mockResolvedValueOnce(done());
    const input = baseInput();
    await runComputerAgentSession(input);

    const req = mockSnaps[0];
    const first = req.input[0];
    expect(first.content.map((c: any) => c.type)).toEqual(["input_text", "input_text", "input_image"]);
    const list = first.content[1].text as string;
    expect(list.startsWith(`${ELEMENT_LIST_MARKER} in Mail (4;`)).toBe(true);
    expect(list).toContain('[1] button "Send" @(100,100 60×20) — press, show_menu');
    expect(list).toContain('[4] text field (secure text field) "Password" @(100,70 200×20) [secure field — value hidden]');
    // Set-of-marks: the image the model sees is NOT the raw frame (marks drawn)…
    const sent = first.content[2].image_url.replace("data:image/jpeg;base64,", "");
    expect(sent).not.toBe(shot.screenshotBase64);
    expect(Buffer.from(sent, "base64").subarray(0, 2).toString("hex")).toBe("ffd8");
    // …tools + doctrine ride along…
    expect(toolNames(0)).toEqual([...COMPUTER_TOOLS.map((t) => t.name), "run_steps", "wait", "click_element", "press", "set_value"]);
    expect(req.instructions).toContain("LABELLED ELEMENTS");
    // …and the user sees why element actions are available.
    expect((input.sendEvent as jest.Mock).mock.calls).toContainEqual(["progress", { message: shot.axStatus }]);
  });

  it("click_element {id} → computer_ax_action AXPress with an identity check, then a fresh screenshot", async () => {
    mockDispatch
      .mockResolvedValueOnce(axShot())
      .mockResolvedValueOnce({ ok: true, axPerformed: "AXPress" })
      .mockResolvedValueOnce(axShot());
    mockVisionChat
      .mockResolvedValueOnce({ functionCalls: [fnCall("click_element", { id: "1", reasoning: "send it" })], text: "" })
      .mockResolvedValueOnce(done("Sent."));
    const r = await runComputerAgentSession(baseInput());
    expect(r.finalResponse).toBe("Sent.");
    expect(mockDispatch.mock.calls.map((c) => c[1])).toEqual(["computer_screenshot", "computer_ax_action", "computer_screenshot"]);
    expect(mockDispatch.mock.calls[1][2]).toEqual({ ref: "ax:4242:w.0.3", action: "AXPress", expect: { role: "AXButton", title: "Send" } });
    expect(lastOutput(1).ok).toBe(true);
    expect(r.input).toMatchObject({ dispatched: 1 });
  });

  it("press {id, action} maps friendly names; set_value {id, value} sets AXValue", async () => {
    mockDispatch
      .mockResolvedValueOnce(axShot())
      .mockResolvedValueOnce({ ok: true })
      .mockResolvedValueOnce(axShot())
      .mockResolvedValueOnce({ ok: true })
      .mockResolvedValueOnce(axShot());
    mockVisionChat
      .mockResolvedValueOnce({ functionCalls: [fnCall("press", { id: 1, action: "show_menu" })], text: "" })
      .mockResolvedValueOnce({ functionCalls: [fnCall("set_value", { id: "3", value: "sam@example.com" })], text: "" })
      .mockResolvedValueOnce(done());
    await runComputerAgentSession(baseInput());
    expect(mockDispatch.mock.calls[1][2]).toMatchObject({ ref: "ax:4242:w.0.3", action: "AXShowMenu" });
    expect(mockDispatch.mock.calls[3][2]).toEqual({ ref: "ax:4242:w.0.5", action: "set_value", value: "sam@example.com", expect: { role: "AXTextField", title: "To" } });
  });

  it("the agent refusing the element action → a coordinate click at the element's box centre, said in the result", async () => {
    mockDispatch
      .mockResolvedValueOnce(axShot())
      .mockResolvedValueOnce({ ok: false, error: "AX_STALE: the element at that place is now a AXGroup — take a fresh screenshot" })
      .mockResolvedValueOnce({ ok: true }) // computer_click fallback
      .mockResolvedValueOnce(axShot());
    mockVisionChat
      .mockResolvedValueOnce({ functionCalls: [fnCall("click_element", { id: "2" })], text: "" })
      .mockResolvedValueOnce(done());
    await runComputerAgentSession(baseInput());
    expect(mockDispatch.mock.calls.map((c) => c[1])).toEqual(["computer_screenshot", "computer_ax_action", "computer_click", "computer_screenshot"]);
    expect(mockDispatch.mock.calls[2][2]).toEqual({ x: 230, y: 110, button: "left", clicks: 1 });
    const out = lastOutput(1);
    expect(out.ok).toBe(true);
    expect(out.element).toContain("AX_STALE");
    expect(out.element).toContain("clicked element [2] at its centre (230,110) instead");
  });

  it("an OLDER agent that does not know computer_ax_action (broker error) also falls back to the box centre", async () => {
    mockDispatch
      .mockResolvedValueOnce(axShot())
      .mockRejectedValueOnce(new Error("Unknown method: computer_ax_action"))
      .mockResolvedValueOnce({ ok: true })
      .mockResolvedValueOnce(axShot());
    mockVisionChat
      .mockResolvedValueOnce({ functionCalls: [fnCall("click_element", { id: "1" })], text: "" })
      .mockResolvedValueOnce(done());
    await runComputerAgentSession(baseInput());
    expect(mockDispatch.mock.calls[2][1]).toBe("computer_click");
    expect(mockDispatch.mock.calls[2][2]).toEqual({ x: 130, y: 110, button: "left", clicks: 1 });
  });

  it("set_value on a SECURE field is refused before anything reaches the device", async () => {
    mockDispatch.mockResolvedValueOnce(axShot());
    mockVisionChat
      .mockResolvedValueOnce({ functionCalls: [fnCall("set_value", { id: "4", value: "hunter2" })], text: "" })
      .mockResolvedValueOnce(done());
    await runComputerAgentSession(baseInput());
    expect(mockDispatch).toHaveBeenCalledTimes(1);
    const out = lastOutput(1);
    expect(out).toEqual({ ok: false, error: expect.stringContaining("secure (password) field") });
  });

  it("an unknown id is refused with the fix named (nothing dispatched)", async () => {
    mockDispatch.mockResolvedValueOnce(axShot());
    mockVisionChat
      .mockResolvedValueOnce({ functionCalls: [fnCall("click_element", { id: "42" })], text: "" })
      .mockResolvedValueOnce(done());
    await runComputerAgentSession(baseInput());
    expect(mockDispatch).toHaveBeenCalledTimes(1);
    expect(lastOutput(1).error).toContain("No element [42]");
  });

  it("only the LATEST element list stays in the input; a Mac frame WITHOUT elements withdraws the element tools", async () => {
    mockDispatch
      .mockResolvedValueOnce(axShot())
      .mockResolvedValueOnce({ ok: true })
      .mockResolvedValueOnce(axShot())
      .mockResolvedValueOnce({ ok: true })
      .mockResolvedValueOnce(plainShot({ axStatus: "accessibility elements unavailable: the helper failed — screenshots only" }));
    mockVisionChat
      .mockResolvedValueOnce({ functionCalls: [fnCall("click_element", { id: "1" })], text: "" })
      .mockResolvedValueOnce({ functionCalls: [fnCall("click_element", { id: "2" })], text: "" })
      .mockResolvedValueOnce(done());
    await runComputerAgentSession(baseInput());
    const second = JSON.stringify(mockSnaps[1].input);
    expect(second.split(ELEMENT_LIST_MARKER).length - 1).toBe(1);
    expect(second).toContain(EARLIER_ELEMENT_LIST_PLACEHOLDER);
    expect(toolNames(1)).toContain("click_element");
    // Third call: the frame had no elements → no list, no element tools.
    expect(toolNames(2)).toEqual([...COMPUTER_TOOLS.map((t) => t.name), "run_steps", "wait"]);
    expect(mockSnaps[2].instructions).not.toContain("LABELLED ELEMENTS");
  });
});

describe("grounding — target instead of id", () => {
  it("ONE grounding call picks the element; its pick is reported and dispatched", async () => {
    mockGroundingChat.mockResolvedValueOnce({
      functionCalls: [fnCall("select_target", { id: "2", reason: "the Cancel button" })], text: "", model: "ui-grounder", role: "computer_vision",
    });
    mockDispatch
      .mockResolvedValueOnce(axShot())
      .mockResolvedValueOnce({ ok: true })
      .mockResolvedValueOnce(axShot());
    mockVisionChat
      .mockResolvedValueOnce({ functionCalls: [fnCall("click_element", { target: "the Cancel button" })], text: "" })
      .mockResolvedValueOnce(done());
    const r = await runComputerAgentSession(baseInput());
    expect(mockGroundingChat).toHaveBeenCalledTimes(1);
    const g = mockGroundingChat.mock.calls[0][0];
    expect(g.tools.map((t: any) => t.name)).toEqual(["select_target"]);
    expect(g.input[0].content[0].text).toContain("Target: the Cancel button");
    expect(g.input[0].content[1].type).toBe("input_image");
    expect(mockDispatch.mock.calls[1]).toEqual(["agent-1", "computer_ax_action", { ref: "ax:4242:w.0.4", action: "AXPress", expect: { role: "AXButton", title: "Cancel" } }, expect.any(Number), expect.anything()]);
    expect(lastOutput(1).grounding).toBe("grounding picked [2] — the Cancel button");
    expect(r.harness?.groundingCalls).toBe(1);
  });

  it("a grounded POINT (nothing listed matches) becomes a plain click there", async () => {
    mockGroundingChat.mockResolvedValueOnce({ functionCalls: [fnCall("select_target", { x: 333, y: 222 })], text: "", role: "grounding" });
    mockDispatch
      .mockResolvedValueOnce(axShot())
      .mockResolvedValueOnce({ ok: true })
      .mockResolvedValueOnce(axShot());
    mockVisionChat
      .mockResolvedValueOnce({ functionCalls: [fnCall("click_element", { target: "the tiny gear icon" })], text: "" })
      .mockResolvedValueOnce(done());
    await runComputerAgentSession(baseInput());
    expect(mockDispatch.mock.calls[1][1]).toBe("computer_click");
    expect(mockDispatch.mock.calls[1][2]).toEqual({ x: 333, y: 222, button: "left", clicks: 1 });
    expect(lastOutput(1).grounding).toContain("located the target at (333,222)");
  });

  it("a grounding failure goes back to the planner verbatim; nothing is dispatched", async () => {
    mockGroundingChat.mockRejectedValueOnce(new Error("no provider in the grounding seat chain answered"));
    mockDispatch.mockResolvedValueOnce(axShot());
    mockVisionChat
      .mockResolvedValueOnce({ functionCalls: [fnCall("press", { target: "the Send button" })], text: "" })
      .mockResolvedValueOnce(done());
    await runComputerAgentSession(baseInput());
    expect(mockDispatch).toHaveBeenCalledTimes(1);
    expect(lastOutput(1).error).toContain("no provider in the grounding seat chain answered");
  });

  it("a DEDICATED grounding seat changes only the doctrine sentence (prefer target descriptions)", async () => {
    mockGroundingConfigured.mockResolvedValue(true);
    mockDispatch.mockResolvedValueOnce(axShot());
    mockVisionChat.mockResolvedValueOnce(done());
    await runComputerAgentSession(baseInput());
    expect(mockSnaps[0].instructions).toContain("A dedicated grounding model is configured");
  });
});

describe("graceful degradation + observe-only", () => {
  it("no elements (older agent / no permission / helper missing): the exact historical tools and input, plus the status line", async () => {
    const shot = plainShot({ axStatus: 'accessibility elements unavailable: the Accessibility permission is not granted to "DigbyHelper" (System Settings → Privacy & Security → Accessibility) — screenshots only' });
    mockDispatch.mockResolvedValueOnce(shot);
    mockVisionChat.mockResolvedValueOnce(done());
    const input = baseInput();
    await runComputerAgentSession(input);
    expect(toolNames(0)).toEqual([...COMPUTER_TOOLS.map((t) => t.name), "run_steps", "wait"]);
    const first = mockSnaps[0].input[0];
    expect(first.content.map((c: any) => c.type)).toEqual(["input_text", "input_image"]);
    expect(first.content[1].image_url).toBe(`data:image/jpeg;base64,${shot.screenshotBase64}`);
    expect(mockSnaps[0].instructions).not.toContain("LABELLED ELEMENTS");
    expect((input.sendEvent as jest.Mock).mock.calls).toContainEqual(["progress", { message: shot.axStatus }]);
  });

  it("an observe-only session is never OFFERED element tools and REFUSES them at the gate", async () => {
    mockDispatch.mockResolvedValueOnce(axShot());
    mockVisionChat
      .mockResolvedValueOnce({ functionCalls: [fnCall("click_element", { id: "1" })], text: "" })
      .mockResolvedValueOnce(done());
    const r = await runComputerAgentSession(baseInput({ inputMode: "observe" }));
    expect(toolNames(0)).not.toContain("click_element");
    expect(mockDispatch).toHaveBeenCalledTimes(1);
    expect(lastOutput(1)).toEqual({ ok: false, error: OBSERVE_ONLY_REFUSAL });
    expect(r.input).toMatchObject({ refused: 1, dispatched: 0 });
  });
});

describe("Windows parity — element ids over the existing UIA list", () => {
  const WIN_TREE = {
    name: "Settings", role: "window", automation_id: "", runtime_id: [1], rect: { x: 0, y: 0, w: 800, h: 600 }, focused: false,
    children: [
      { name: "Apply", role: "button", automation_id: "apply", runtime_id: [42, 7], rect: { x: 600, y: 540, w: 80, h: 30 }, focused: false, children: [] },
      { name: "Dark mode", role: "check box", automation_id: "", runtime_id: [42, 8], rect: { x: 20, y: 100, w: 120, h: 20 }, focused: false, children: [] },
    ],
  };

  it("the shipped agent's uiaText/uiaTreeData/uiaNodeCount reach the model; click_element → computer_uia_invoke", async () => {
    mockListAgents.mockResolvedValue([winRow()]);
    mockDispatch
      .mockResolvedValueOnce(plainShot()) // initial
      .mockResolvedValueOnce({ ok: true, action: "uia_tree", uiaText: "- window \"Settings\"\n  - button \"Apply\" #42.7", uiaTreeData: WIN_TREE, uiaNodeCount: 3 })
      .mockResolvedValueOnce({ ok: true }) // uia_invoke
      .mockResolvedValueOnce(plainShot()); // follow-up screenshot
    mockVisionChat
      .mockResolvedValueOnce({ functionCalls: [fnCall("uia_tree", {})], text: "" })
      .mockResolvedValueOnce({ functionCalls: [fnCall("click_element", { id: "2" })], text: "" })
      .mockResolvedValueOnce(done());
    await runComputerAgentSession(baseInput());

    const afterTree = JSON.stringify(mockSnaps[1].input);
    expect(afterTree).toContain('button \\"Apply\\" #42.7'); // the tree text (was "" before the field-name fix)
    expect(afterTree).toContain(`${ELEMENT_LIST_MARKER} (3; from the last uia_tree read`);
    expect(afterTree).toContain('[2] button \\"Apply\\" — invoke, focus');
    expect(toolNames(1)).toEqual(expect.arrayContaining(ELEMENT_TOOLS.map((t) => t.name)));
    expect(mockDispatch.mock.calls.map((c) => c[1])).toEqual(["computer_screenshot", "computer_uia_tree", "computer_uia_invoke", "computer_screenshot"]);
    expect(mockDispatch.mock.calls[2][2]).toEqual({ runtime_id: [42, 7], pattern: "invoke" });
    expect(mockDispatch.mock.calls[2][4].minAgentVersion).toBe("0.9.0");
    // The UIA list stays visible after the follow-up screenshot (runtime ids stay valid).
    const third = JSON.stringify(mockSnaps[2].input);
    expect(third).toContain('[2] button \\"Apply\\"');
    expect(toolNames(2)).toContain("click_element");
  });

  it("Windows sessions without a uia_tree read keep the historical tool list", async () => {
    mockListAgents.mockResolvedValue([winRow()]);
    mockDispatch.mockResolvedValueOnce(plainShot());
    mockVisionChat.mockResolvedValueOnce(done());
    await runComputerAgentSession(baseInput());
    expect(toolNames(0)).not.toContain("click_element");
  });
});

// Production port (2026-11-20): the Mac agents in the field today (the
// DMG-bundled 0.6.3, the self-updated 0.9.25) ship no digby-ax helper. The
// backend feature-detects by agentVersion (availability.ts
// AX_ACTION_DISPATCH_MIN_AGENT_VERSION): an element list from an older agent
// is IGNORED (byte-identical screenshot-only session), and the AX command is
// dispatched under the same floor so an older clone never claims it.
describe("macOS — agent version gate (AX_ACTION_DISPATCH_MIN_AGENT_VERSION)", () => {
  it.each(["0.6.3", "0.9.25"])("agent %s: elements on the frame are ignored — historical tools, input and no status line", async (agentVersion) => {
    mockListAgents.mockResolvedValue([macRow({ agentVersion })]);
    mockDispatch.mockResolvedValueOnce(axShot());
    mockVisionChat.mockResolvedValueOnce(done());
    const input = baseInput();
    await runComputerAgentSession(input);
    expect(toolNames(0)).toEqual([...COMPUTER_TOOLS.map((t) => t.name), "run_steps", "wait"]);
    expect(mockSnaps[0].input[0].content.map((c: any) => c.type)).toEqual(["input_text", "input_image"]);
    expect(mockSnaps[0].instructions).not.toContain("LABELLED ELEMENTS");
    expect((input.sendEvent as jest.Mock).mock.calls.some((c) => /accessibility tree/.test(String(c[1]?.message)))).toBe(false);
  });

  it("computer_ax_action is dispatched under the 0.9.26 floor", async () => {
    mockDispatch
      .mockResolvedValueOnce(axShot())
      .mockResolvedValueOnce({ ok: true, axPerformed: "AXPress" })
      .mockResolvedValueOnce(axShot());
    mockVisionChat
      .mockResolvedValueOnce({ functionCalls: [fnCall("click_element", { id: "1" })], text: "" })
      .mockResolvedValueOnce(done());
    await runComputerAgentSession(baseInput());
    expect(mockDispatch.mock.calls[1][1]).toBe("computer_ax_action");
    expect(mockDispatch.mock.calls[1][4]).toEqual({ minAgentVersion: "0.9.26", capability: "computer" });
  });
});

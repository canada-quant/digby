/**
 * Ticket 8f173260 — computer_task long-text input: PASTE, don't type.
 *
 * THE MISHAP (2026-11-07/08, owner's Windows box examplelabtenant-msi-win): a lane
 * needed to read a logged-in web session's own API JSON, so it drove Firefox's
 * DevTools console through computer_task and injected a ~1500-char JS
 * one-liner. The sub-agent TYPED it (there was no other verb) and the console
 * saw a corrupted script: zero visible effect, no error, ~67% pixel change on
 * Enter (so the Enter landed — the script did not). Dispatch
 * ct_bbdbd81c7f52b776, 12 steps / 14 frames, every harness counter clean:
 * the pixel diff cannot tell "the script ran and changed nothing visible"
 * from "the script never ran".
 *
 * The staged alternative (7 short typed commands) died a second way: a console
 * AUTOCOMPLETE popup appeared mid-sequence, Esc lost focus, and the paint
 * command never ran (dispatch ct_7bcb3e3fff204534).
 *
 * THE FIX (this suite's subject) — a `paste` action: set the OS clipboard and
 * send the paste chord, so a long payload arrives as ONE atomic insertion.
 * Pinned here, per the __replays__ convention, in BOTH directions:
 *   - the defect shape cannot recur: a long `type` on a paste-capable device
 *     is REROUTED to paste before dispatch (the model's verb choice can no
 *     longer produce a silent no-op), and it reaches the device as
 *     `computer_paste` — never `computer_type`;
 *   - the honest twins stay clean: short typing is untouched (paste must not
 *     hijack a filename), a Mac / pre-0.9.2 agent is untouched (no clipboard
 *     method exists there, so the reroute would convert a working action into
 *     a refused one), and the macOS tool array stays byte-identical;
 *   - the gates: paste is an INPUT action (refused in observe-only sessions),
 *     it counts as a mutating input for the dead-input watchdog, and its
 *     tool/dispatch floors are ONE constant shared by the offer and dispatch
 *     halves.
 */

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

import {
  runComputerAgentSession,
  computerToolsForPlatform,
  pasteToolsAvailable,
  rerouteLongTypeToPaste,
  observeOnlyTools,
  COMPUTER_TOOLS,
  TYPE_TO_PASTE_THRESHOLD,
} from "./computer-loop";
import { PASTE_DISPATCH_MIN_AGENT_VERSION } from "./availability";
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

const agentRow = (over: Record<string, unknown> = {}) => ({
  id: "agent-win-1",
  label: "examplelabtenant-msi-win",
  deviceName: "examplelabtenant-msi-win",
  platform: "windows",
  capabilities: ["browser", "computer"],
  isDefault: true,
  agentVersion: "0.9.2",
  lastSeenAt: new Date(),
  ...over,
});

// Content-rich frames (the 6f4f8b36 calibration: ~0.18 bpp).
const RICH_A = {
  ok: true,
  screenshotBase64: "RnJhbWUx".repeat(46000),
  imageWidth: 1568,
  imageHeight: 980,
  screenWidth: 2560,
  screenHeight: 1600,
  frontmostApp: "Firefox",
};
const RICH_B = { ...RICH_A, screenshotBase64: "RnJhbWUy".repeat(46000) };

const fullInput = () => ({
  userId: "user-1",
  chatId: null,
  message: "In the Firefox DevTools console, paint the /api/stream JSON on a black page.",
  sendEvent: jest.fn(),
});

const observeInput = () => ({ ...fullInput(), inputMode: "observe" as const });

const fnCall = (
  name: string,
  args: Record<string, unknown>,
  callId = `call_${Math.random().toString(36).slice(2, 8)}`,
) => ({ callId, name, arguments: JSON.stringify(args) });

/** The defect's payload class: one long JS line, quote- and punctuation-heavy
 *  exactly like the real one (so a naive "short string" probe cannot pass). */
const LONG_JS =
  "(async()=>{const F=await(await fetch('/api/stream?postId=123',{credentials:'include'})).json();" +
  "const N='NQ8X2V4';const A=F.posts||F.data||F;document.documentElement.style.background='#000';" +
  "document.body.style.background='#000';const p=document.createElement('pre');" +
  "p.textContent=N+'\\n'+JSON.stringify(A,null,2);" +
  "p.style.cssText='position:fixed;inset:0;margin:0;padding:24px;background:#000;color:#fff;" +
  "font:16px/ui-monospace,monospace;white-space:pre-wrap;overflow:auto;z-index:2147483647';" +
  "document.body.appendChild(p)})()";

const patchedFilters = ["computer_screenshot", "computer_paste", "computer_type"];

beforeEach(() => {
  jest.clearAllMocks();
  mockVisionConfigured.mockReturnValue(true);
  mockIsOnline.mockReturnValue(true);
  mockListAgents.mockResolvedValue([agentRow()]);
  mockAcquireLock.mockResolvedValue("lock-token-1");
});

describe("DEFECT A replay — a long payload is PASTED, never typed", () => {
  it("THE DEFECT: a ~1500-char `type` reaches the device as computer_paste and carries the payload byte-for-byte", async () => {
    const input = fullInput();
    // Sanity: the payload is in the class that actually broke.
    expect(LONG_JS.length).toBeGreaterThan(500);

    mockDispatch.mockImplementation(async (_id: string, method: string) =>
      method === "computer_screenshot" ? (mockDispatch.mock.calls.length % 2 === 0 ? RICH_A : RICH_B) : { ok: true },
    );
    mockVisionChat
      .mockResolvedValueOnce({ functionCalls: [fnCall("type", { text: LONG_JS })], text: "" })
      .mockResolvedValueOnce({ functionCalls: [fnCall("done", { message: "painted" })], text: "" });

    const r = await runComputerAgentSession(input);

    const methods = mockDispatch.mock.calls.map((c) => String(c[1]));
    // THE pin: the long text never travelled through the typing path.
    expect(methods).not.toContain("computer_type");
    expect(methods).toContain("computer_paste");
    // …and the exact payload arrived (no truncation, no escaping).
    const pasteCall = mockDispatch.mock.calls.find((c) => String(c[1]) === "computer_paste")!;
    expect(pasteCall[2]).toEqual({ text: LONG_JS });
    expect(r.steps).toBe(2);
  });

  it("the model's own `paste` call is dispatched verbatim too (the preferred verb)", async () => {
    mockDispatch.mockImplementation(async (_id: string, method: string) =>
      method === "computer_screenshot" ? RICH_A : { ok: true },
    );
    mockVisionChat
      .mockResolvedValueOnce({ functionCalls: [fnCall("paste", { text: LONG_JS })], text: "" })
      .mockResolvedValueOnce({ functionCalls: [fnCall("done", { message: "painted" })], text: "" });

    await runComputerAgentSession(fullInput());

    const pasteCall = mockDispatch.mock.calls.find((c) => String(c[1]) === "computer_paste")!;
    expect(pasteCall[2]).toEqual({ text: LONG_JS });
  });

  it("HONEST TWIN: a SHORT type is still typed — paste never hijacks ordinary input", async () => {
    mockDispatch.mockImplementation(async (_id: string, method: string) =>
      method === "computer_screenshot" ? RICH_A : { ok: true },
    );
    mockVisionChat
      .mockResolvedValueOnce({ functionCalls: [fnCall("type", { text: "patreon-feed.json" })], text: "" })
      .mockResolvedValueOnce({ functionCalls: [fnCall("done", { message: "typed" })], text: "" });

    await runComputerAgentSession(fullInput());

    const methods = mockDispatch.mock.calls.map((c) => String(c[1]));
    expect(methods).toContain("computer_type");
    expect(methods).not.toContain("computer_paste");
  });
});

describe("the reroute gate — it can only fire where a paste can actually be claimed", () => {
  it("rerouteLongTypeToPaste: long text flips to paste on a paste-capable device", () => {
    const out = rerouteLongTypeToPaste({ name: "type", text: LONG_JS }, true);
    expect(out.rerouted).toBe(true);
    expect(out.action.name).toBe("paste");
    expect(out.action.text).toBe(LONG_JS);
  });

  it("rerouteLongTypeToPaste: never reroutes when the device cannot paste (Mac / old Windows agent)", () => {
    const out = rerouteLongTypeToPaste({ name: "type", text: LONG_JS }, false);
    expect(out.rerouted).toBe(false);
    expect(out.action.name).toBe("type");
  });

  it("rerouteLongTypeToPaste: short text stays typed, and non-type actions are untouched", () => {
    expect(rerouteLongTypeToPaste({ name: "type", text: "abc" }, true).rerouted).toBe(false);
    expect(rerouteLongTypeToPaste({ name: "click", x: 1, y: 2 }, true).rerouted).toBe(false);
    expect(rerouteLongTypeToPaste({ name: "paste", text: LONG_JS }, true).rerouted).toBe(false);
  });

  it("rerouteLongTypeToPaste: the threshold boundary is exact", () => {
    const at = "x".repeat(TYPE_TO_PASTE_THRESHOLD);
    const over = "x".repeat(TYPE_TO_PASTE_THRESHOLD + 1);
    expect(rerouteLongTypeToPaste({ name: "type", text: at }, true).rerouted).toBe(false);
    expect(rerouteLongTypeToPaste({ name: "type", text: over }, true).rerouted).toBe(true);
  });

  it("a macOS device NEVER gets the reroute — the macOS agent has no clipboard action", () => {
    expect(pasteToolsAvailable("macos", "0.9.99")).toBe(false);
    expect(pasteToolsAvailable(null, "0.9.99")).toBe(false);
  });

  it("a pre-0.9.2 Windows agent keeps typing: the offer gate and the reroute agree", () => {
    expect(pasteToolsAvailable("windows", "0.9.1")).toBe(false);
    expect(pasteToolsAvailable("windows", PASTE_DISPATCH_MIN_AGENT_VERSION)).toBe(true);
    expect(pasteToolsAvailable("windows", "0.9.3")).toBe(true);
    expect(pasteToolsAvailable("windows", null)).toBe(false);
  });

  it("WIRING: an old Windows agent is never rerouted in a real session (typing still works there)", async () => {
    mockListAgents.mockResolvedValue([agentRow({ agentVersion: "0.9.1" })]);
    mockDispatch.mockImplementation(async (_id: string, method: string) =>
      method === "computer_screenshot" ? RICH_A : { ok: true },
    );
    mockVisionChat
      .mockResolvedValueOnce({ functionCalls: [fnCall("type", { text: LONG_JS })], text: "" })
      .mockResolvedValueOnce({ functionCalls: [fnCall("done", { message: "typed" })], text: "" });

    await runComputerAgentSession(fullInput());

    const methods = mockDispatch.mock.calls.map((c) => String(c[1]));
    expect(methods).toContain("computer_type");
    expect(methods).not.toContain("computer_paste");
  });
});

describe("the tool offer — version-gated, Windows-only, never inside COMPUTER_TOOLS", () => {
  it("macOS keeps the historical array byte-identically (product copy pin)", () => {
    expect(computerToolsForPlatform(null, "0.9.99")).toBe(COMPUTER_TOOLS);
    expect(computerToolsForPlatform("macos", "0.9.99")).toBe(COMPUTER_TOOLS);
  });

  it("a paste-capable Windows agent is OFFERED paste alongside the UIA pair", () => {
    const names = computerToolsForPlatform("windows", "0.9.2").map((t) => t.name);
    expect(names).toContain("paste");
    expect(names).toContain("uia_tree");
    expect(names).toContain("uia_invoke");
  });

  it("a 0.9.1 Windows agent is offered UIA but NOT paste (no 45s broker-timeout trap)", () => {
    const names = computerToolsForPlatform("windows", "0.9.1").map((t) => t.name);
    expect(names).toContain("uia_tree");
    expect(names).not.toContain("paste");
  });

  it("a 0.8.x Windows agent is offered neither (both floors are respected)", () => {
    const names = computerToolsForPlatform("windows", "0.8.9").map((t) => t.name);
    expect(names).not.toContain("paste");
    expect(names).not.toContain("uia_tree");
  });

  it("the paste tool's description steers the model to it for LONG text and states the fallback", () => {
    const tool = computerToolsForPlatform("windows", "0.9.2").find((t) => t.name === "paste")!;
    expect(tool.description.toLowerCase()).toContain("long");
    expect(tool.description.toLowerCase()).toContain("type");
    // The schema's only required arg is the payload.
    expect(tool.parameters.required).toEqual(["text"]);
  });

  it("the paste description warns that a console's FIRST paste is refused until 'allow pasting'", () => {
    // The paste-protection lock is a fresh-profile edge on the ticket's OWN
    // scenario (a script pasted into Firefox DevTools): the chord lands, nothing
    // is inserted, and the action still reports success — the identical
    // silent-no-op shape Defect A reported, now on the new path. The model can
    // only recover if the description tells it the refusal exists and that the
    // lock is cleared by TYPING the phrase (a paste cannot clear itself).
    const desc = computerToolsForPlatform("windows", "0.9.2")
      .find((t) => t.name === "paste")!.description.toLowerCase();
    expect(desc).toContain("allow pasting");
    expect(desc).toMatch(/first paste/);
    // The recovery must be a TYPE, never another paste.
    expect(desc).toMatch(/typing the phrase allow pasting|use type/);
  });
});

describe("the gates a new INPUT action must join", () => {
  it("paste is REFUSED in an observe-only session — never dispatched to the device", async () => {
    mockDispatch.mockResolvedValue(RICH_A); // screenshots only
    mockVisionChat
      .mockResolvedValueOnce({ functionCalls: [fnCall("paste", { text: LONG_JS })], text: "" })
      .mockResolvedValueOnce({ functionCalls: [fnCall("done", { message: "done" })], text: "" });

    await runComputerAgentSession(observeInput());

    const methods = mockDispatch.mock.calls.map((c) => String(c[1]));
    expect(methods).not.toContain("computer_paste");
    const outputs = (mockVisionChat.mock.calls.at(-1)?.[0]?.input as any[])
      .filter((i: any) => i?.type === "function_call_output")
      .map((i: any) => JSON.parse(i.output));
    expect(outputs.find((o: any) => o.ok === false)?.error).toContain("OBSERVE-ONLY SESSION");
  });

  it("the camera-only vocabulary never offers paste", () => {
    const names = observeOnlyTools("windows", "0.9.2").map((t) => t.name);
    expect(names).not.toContain("paste");
  });

  it("a REROUTED long type is also refused in observe-only mode (the reroute cannot smuggle input past the gate)", async () => {
    mockDispatch.mockResolvedValue(RICH_A);
    mockVisionChat
      .mockResolvedValueOnce({ functionCalls: [fnCall("type", { text: LONG_JS })], text: "" })
      .mockResolvedValueOnce({ functionCalls: [fnCall("done", { message: "done" })], text: "" });

    await runComputerAgentSession(observeInput());

    const methods = mockDispatch.mock.calls.map((c) => String(c[1]));
    expect(methods.filter((m) => patchedFilters.includes(m) && m !== "computer_screenshot")).toEqual([]);
  });

  it("paste counts as a MUTATING input so the dead-input watchdog can see it no-op", async () => {
    // A paste whose frame never changes must score no-change strikes exactly
    // like a click/type would — a silently dead paste is the DEFECT this
    // ticket is about, and a watchdog that ignores it cannot report it.
    mockDispatch.mockImplementation(async (_id: string, method: string) =>
      method === "computer_screenshot" ? RICH_A : { ok: true },
    );
    mockVisionChat.mockImplementation(async () => {
      const n = mockVisionChat.mock.calls.length;
      if (n === 1) return { functionCalls: [fnCall("paste", { text: LONG_JS })], text: "" };
      if (n === 2) return { functionCalls: [fnCall("paste", { text: LONG_JS + " " })], text: "" };
      if (n === 3) return { functionCalls: [fnCall("done", { message: "no change observed" })], text: "" };
      return { functionCalls: [fnCall("done", { message: "done" })], text: "" };
    });

    const r = await runComputerAgentSession(fullInput());
    // Two identical frames after two pastes — the harness must have MEASURED
    // the no-change (a paste is input), not treated it as a free read.
    const harnessLines = (mockVisionChat.mock.calls.at(-1)?.[0]?.input as any[])
      .filter((i: any) => i?.type === "function_call_output")
      .map((i: any) => String(i.output))
      .join("\n");
    expect(harnessLines).toMatch(/no visible change|identical|NO VISIBLE CHANGE/i);
    expect(r.steps).toBeGreaterThan(0);
  });
});

describe("the ONE constant — offer gate and dispatch gate cannot drift", () => {
  it("the dispatch floor is the version the tool offer uses (0.9.2)", () => {
    expect(PASTE_DISPATCH_MIN_AGENT_VERSION).toBe("0.9.2");
    expect(pasteToolsAvailable("windows", PASTE_DISPATCH_MIN_AGENT_VERSION)).toBe(true);
  });

  it("the offered paste tool is the same def the loop dispatches from (one action name, no alias)", async () => {
    // Whatever the model calls, the wire method is computer_<name> built in
    // the driver — pin that the offered name IS the dispatched verb.
    const offered = computerToolsForPlatform("windows", "0.9.2").find((t) => t.name === "paste")!;
    mockDispatch.mockImplementation(async (_id: string, method: string) =>
      method === "computer_screenshot" ? RICH_A : { ok: true },
    );
    mockVisionChat
      .mockResolvedValueOnce({ functionCalls: [fnCall(offered.name, { text: LONG_JS })], text: "" })
      .mockResolvedValueOnce({ functionCalls: [fnCall("done", { message: "ok" })], text: "" });
    await runComputerAgentSession(fullInput());
    expect(mockDispatch.mock.calls.map((c) => String(c[1]))).toContain(`computer_${offered.name}`);
  });
});
/**
 * 6e72d4f4 — computer_task must enumerate ALL displays and let the capture
 * target be selected (multi-display Mac).
 *
 * THE INCIDENT (example-lab-node-mbp-1, agent 0.9.29, live-probed 2026-12-01):
 * computer_task reported displays=1 with an external DELL U2723QE attached —
 * the topology listed ONLY the external, the frontmost window (Terminal) sat
 * on the unlisted built-in, so frontmostWindowDisplayId resolved to null,
 * [FOCUS ON UNCAPTURED DISPLAY] could NOT fire, and the model silently graded
 * wallpaper-only frames. Three surface gaps closed here:
 *   (a) displayListLine/offTopology: the loop enumerates EVERY display for the
 *       model and fires [FRONTMOST WINDOW NOT ON ANY ENUMERATED DISPLAY] when
 *       the frontmost window's KNOWN frame is outside them all;
 *   (b) captureTargetSupported: Mac agent ≥ 0.9.31 honors the per-call
 *       captureDisplay param; older agents / Windows never do;
 *   (c) the tool-result header carries the full displayList: segment + the
 *       agent's captureWarning, while the claims parser's `displays=N` token
 *       stays byte-compatible;
 *   (d) the driver threads the per-task target into every computer_screenshot
 *       dispatch, and the tool schema exposes it.
 */

import {
  displayListLine,
  offTopology,
  offTopologyNotice,
  OFF_TOPOLOGY_TAG,
  focusSplit,
  FOCUS_SPLIT_TAG,
} from "./computer-loop";
import { captureTargetSupported, CAPTURE_TARGET_DISPATCH_MIN_AGENT_VERSION } from "./availability";
import { LocalComputerDriver } from "./driver";
import { formatComputerTaskToolResult } from "../tool-executor";
import { parseHarnessCounters } from "../chat-agent/computer-task-claims";
import { ComputerAgentResult } from "./types";
import { agentBroker } from "../imessage/agent-link";

jest.mock("../imessage/agent-link", () => ({
  agentBroker: { dispatch: jest.fn() },
}));
jest.mock("../../../utils/logger", () => ({
  __esModule: true,
  default: { info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() },
}));
// tool-executor pulls a wide import graph; the formatter is pure, so stub the
// heavy leaves it touches at module load.
jest.mock("../../../config/database", () => ({ __esModule: true, default: {} }));
jest.mock("../../../config/redis", () => ({ __esModule: true, default: {} }));

const mockDispatch = agentBroker.dispatch as jest.Mock;

const DELL = { id: 2, index: 1, x: 0, y: 0, width: 1920, height: 1080, pixelWidth: 3840, pixelHeight: 2160, name: "DELL U2723QE" };
const BUILTIN = { id: 1, index: 2, x: 1920, y: 0, width: 1512, height: 982, pixelWidth: 3024, pixelHeight: 1964, name: "Built-in Retina" };

// ── (a) enumerate + off-topology ──────────────────────────────────────────────

describe("displayListLine — every display, not just the captured one", () => {
  it("renders the full list with index, id, name, size and position", () => {
    const line = displayListLine({ displays: [DELL, BUILTIN] });
    expect(line).toContain("Displays (2):");
    expect(line).toContain("1 — id 2 \"DELL U2723QE\" 1920×1080 at 0,0");
    expect(line).toContain("2 — id 1 \"Built-in Retina\" 1512×982 at 1920,0");
  });

  it("empty for older agents (no list) — never a fabricated enumeration", () => {
    expect(displayListLine({})).toBe("");
    expect(displayListLine({ displays: [] })).toBe("");
    expect(displayListLine({ displays: undefined })).toBe("");
  });
});

describe("offTopology — the incident's silent-wallpaper signal", () => {
  it("incident replay: frontmost window on the UNLISTED built-in, only the DELL enumerated → fires", () => {
    const obs = {
      displays: [DELL],
      frontmostWindowFrame: { x: 1920, y: 100, w: 800, h: 600 },
      frontmostApp: "Terminal",
      frontmostWindow: "zsh",
    };
    expect(offTopology(obs)).toBe(true);
    expect(offTopologyNotice(obs)).toContain(OFF_TOPOLOGY_TAG);
    expect(offTopologyNotice(obs)).toContain("NOT on any of the 1 enumerated display(s)");
    // and focusSplit still cannot fire (both ids needed) — the gap this closes
    expect(focusSplit({ displayId: 2, frontmostWindowDisplayId: null as number | null })).toBe(false);
  });

  it("the same window with the built-in enumerated → does not fire (post-fix agent)", () => {
    expect(offTopology({ displays: [DELL, BUILTIN], frontmostWindowFrame: { x: 1920, y: 100, w: 800, h: 600 } })).toBe(false);
  });

  it("never fires on unknown geometry (no false conviction)", () => {
    expect(offTopology({ displays: [DELL] })).toBe(false);
    expect(offTopology({ displays: [DELL], frontmostWindowFrame: { x: 5, y: 5, w: 0, h: 5 } })).toBe(false);
    expect(offTopology({ displays: [], frontmostWindowFrame: { x: 5, y: 5, w: 5, h: 5 } })).toBe(false);
  });

  it("an ordinary focus split (both ids known) still uses the FOCUS tag, not the off-topology tag", () => {
    const split = { displayId: 2, frontmostWindowDisplayId: 1, displayCount: 2, frontmostApp: "Terminal" };
    expect(focusSplit(split)).toBe(true);
    // the off-topology notice is a SEPARATE class: the window's display is
    // unknown because it is not in the list at all
    expect(offTopology(split as never)).toBe(false);
    void FOCUS_SPLIT_TAG;
  });
});

// ── (b) version gate ──────────────────────────────────────────────────────────

describe("captureTargetSupported", () => {
  it("Mac agent ≥ 0.9.31 honors the param; 0.9.29 (the incident agent) does not", () => {
    expect(captureTargetSupported("macos", "0.9.31")).toBe(true);
    expect(captureTargetSupported("macos", "0.9.31")).toBe(true);
    expect(captureTargetSupported("macos", "0.9.29")).toBe(false);
    expect(captureTargetSupported("macos", null)).toBe(false);
  });

  it("Windows never gets capture targets", () => {
    expect(captureTargetSupported("windows", "9.9.9")).toBe(false);
  });

  it("the dispatch floor stays 0.9.31 (the version that shipped captureDisplay; the tree ships 0.9.38)", () => {
    expect(CAPTURE_TARGET_DISPATCH_MIN_AGENT_VERSION).toBe("0.9.31");
  });
});

// ── (c) the tool-result header surface ────────────────────────────────────────

describe("formatComputerTaskToolResult — the header enumerates every display", () => {
  const base = {
    finalResponse: "done",
    localStatus: "connected (Mac app v0.9.31)",
    platform: "macos" as const,
    steps: 2,
  };

  it("carries the displayList: segment and the CAPTURE WARNING, and keeps the claims token displays=N parseable", () => {
    const r = formatComputerTaskToolResult({
      ...base,
      harness: {
        refusedRepeats: 0,
        noChangeStrikes: 0,
        degenerateFrames: 0,
        frameGeometry: "1568×882",
        displayCount: 1,
        displayList: "1 display: #1 DELL U2723QE 1920×1080 at 0,0",
        captureWarning:
          "frontmost window \"zsh\" (Terminal) is NOT on any enumerated display — the display list may be incomplete; the capture may show wallpaper while your windows are elsewhere",
        probesRun: 1,
        probesPassed: 1,
        probesConclusive: 1,
        inputProven: true,
        frontmostChanges: 0,
        probeFrameReplays: 0,
        visionCalls: 0,
        visionCallsWithImage: 0,
      },
    } as unknown as ComputerAgentResult);
    expect(r).toContain("displays=1"); // the claims parser's token, unchanged
    expect(r).toContain("displayList: 1 display: #1 DELL U2723QE 1920×1080 at 0,0");
    expect(r).toContain("CAPTURE WARNING:");
    expect(r).toContain("NOT on any enumerated display");
  });

  it("review B2: the claims parser keeps probe=/input-proven on a NEW-shape header (displayList present, no brackets)", () => {
    const r = formatComputerTaskToolResult({
      ...base,
      harness: {
        refusedRepeats: 0,
        noChangeStrikes: 0,
        degenerateFrames: 0,
        frameGeometry: "1568×882",
        displayCount: 2,
        displayList: "2 displays: #1 DELL U2723QE 1920×1080 at 0,0 · #2 Built-in Retina 1512×982 at 1920,0",
        captureWarning: "",
        probesRun: 2,
        probesPassed: 2,
        probesConclusive: 2,
        inputProven: true,
        frontmostChanges: 1,
        probeFrameReplays: 0,
        visionCalls: 0,
        visionCallsWithImage: 0,
      },
    } as unknown as ComputerAgentResult);
    // Re-parse the rendered header with the SHIPPED claims parser: the harness
    // segment regex stops at the first `]`, so a bracketed displayList used to
    // swallow probe=/input-proven (weakening the 4c7aebf7 guard on exactly the
    // multi-display Macs this ticket targets). The `#N` form keeps everything.
    const parsed = parseHarnessCounters(r);
    expect(parsed).not.toBeNull();
    expect(parsed?.displays).toBe(2);
    expect(parsed?.probesRun).toBe(2);
    expect(parsed?.probesPassed).toBe(2);
    expect(parsed?.inputProven).toBe(true);
  });

  it("older agents (no displayList, no warning) render the historical header byte-shape", () => {
    const r = formatComputerTaskToolResult({
      ...base,
      localStatus: "connected (Mac app v0.9.29)",
      harness: {
        refusedRepeats: 0,
        noChangeStrikes: 0,
        degenerateFrames: 0,
        frameGeometry: "1568×882",
        displayCount: 1,
        displayList: "",
        captureWarning: "",
        probesRun: 0,
        probesPassed: 0,
        probesConclusive: 0,
        inputProven: false,
        frontmostChanges: 0,
        probeFrameReplays: 0,
        visionCalls: 0,
        visionCallsWithImage: 0,
      },
    } as unknown as ComputerAgentResult);
    expect(r).toContain("displays=1");
    expect(r).not.toContain("displayList:");
    expect(r).not.toContain("CAPTURE WARNING");
  });
});

// ── (d) the driver threads the per-task target into every screenshot ──────────

describe("LocalComputerDriver.captureDisplay — per-task capture target on the dispatch", () => {
  afterEach(() => mockDispatch.mockReset());

  it("unset (the historical path) dispatches computer_screenshot with NO params", async () => {
    mockDispatch.mockResolvedValue({ ok: true, action: "screenshot" });
    const d = new LocalComputerDriver("agent-1");
    await d.execute({ name: "screenshot" } as never);
    expect(mockDispatch).toHaveBeenCalledWith("agent-1", "computer_screenshot", {}, expect.any(Number), expect.anything());
  });

  it("set (per-task target) rides EVERY computer_screenshot dispatch", async () => {
    mockDispatch.mockResolvedValue({ ok: true, action: "screenshot" });
    const d = new LocalComputerDriver("agent-1");
    d.captureDisplay = "System Settings";
    await d.execute({ name: "screenshot" } as never);
    expect(mockDispatch).toHaveBeenCalledWith(
      "agent-1",
      "computer_screenshot",
      { captureDisplay: "System Settings" },
      expect.any(Number),
      expect.anything(),
    );
  });
});

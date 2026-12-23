/**
 * Ticket cc8f290b — "computer_task delivers no readable frames and prelogin_input
 * stays unavailable".
 *
 * THE INCIDENT (2026-11-10T03:37–03:39Z, device examplelabtenant-mbp-1, agent v0.9.25).
 * Two computer_task runs on a paired Mac captured frames (frames: 5 and 9;
 * frame=1568x882, displays=1, refusedRepeats=0 noChangeStrikes=0
 * degenerateFrames=0) while the sub-agent reported NO image content at all — it
 * could describe no window, only re-quote the harness's own measurements
 * ("16.4% of pixels changed / frontmost unchanged (Terminal)"). Both envelopes
 * also carried `prelogin_input: unavailable`, and one sub-agent claimed it had
 * typed a Terminal command and read `bash: aws: command not found` back — a
 * claim the calling lane rightly refused to act on, because with input not armed
 * the keystrokes need never have been delivered. The lane could not tell "the
 * owner was active, so the gate refused my input" from "input was never armed":
 * opposite facts, identical words.
 *
 * THE DEFECTS THIS SUITE REPLAYS (all three verified against the pre-fix source):
 *   1. THE WRAP-UP WENT OUT BLIND. computer-loop.ts's forced wrap-up called
 *      `stripOlderImages(inputItems)` — which rewrites EVERY user-role
 *      `input_image` part into placeholder text, including the newest — and then
 *      asked the model to "summarize concretely what you did and saw". On a run
 *      that hit the step cap or the deadline that call PRODUCES the final
 *      answer, so the answer was written with zero image parts. Captures are
 *      counted at `stampFrame`, never compared with deliveries, so the envelope
 *      still advertised `frames: N`.
 *   2. REFUSED-vs-NEVER-ARMED WAS UNREPRESENTABLE. `prelogin` carries the
 *      per-DEVICE capability ('available' | 'unavailable'), which says nothing
 *      about this run. Nothing counted the input actions the observe-only gate
 *      refused against those it dispatched.
 *   3. CAPTURED WAS NEVER COMPARED WITH DELIVERED. No counter existed for
 *      vision requests that carried an image, so "frames: 9" and "the model saw
 *      nothing" could be true at once with nothing in the result to show it.
 *
 * THE FIX (this suite pins it, RED first — each assertion below fails on the
 * pre-fix source):
 *   • the wrap-up re-attaches the newest frame after stripping history, says
 *     which pixel space it is in, and — when no frame exists — says so instead
 *     of inviting the model to describe a screen it cannot see;
 *   • every vision request is counted, and the ones carrying an image are
 *     counted separately (`visionCalls` / `visionCallsWithImage`);
 *   • the envelope carries a closed per-RUN `input` verdict composed from the
 *     dispatched/refused counts, and the tool-result header renders its two
 *     dangerous states LOUD.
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

import { runComputerAgentSession } from "./computer-loop";
import {
  inputVerdict,
  inputVerdictBlocksClaims,
  renderInputVerdict,
  wrapUpInstruction,
  type InputVerdictKind,
} from "./input-verdict";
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

// The incident's own frame geometry (1568×882) — the harness reported it while
// the model had no image, which is the whole point.
const RICH = {
  ok: true,
  screenshotBase64: "RnJhbWUx".repeat(46000),
  imageWidth: 1568,
  imageHeight: 882,
  screenWidth: 1512,
  screenHeight: 982,
};

const agentRow = (over: Record<string, unknown> = {}) => ({
  id: "agent-1",
  userId: "user-1",
  label: "examplelabtenant-mbp-1",
  deviceId: "device-1",
  isDefault: true,
  // v0.9.25 — the version the ticket names.
  agentVersion: "0.9.25",
  lastSeenAt: new Date(),
  ...over,
});

const baseInput = (over: Record<string, unknown> = {}) => ({
  userId: "user-1",
  chatId: null,
  message: "Open Terminal and run `aws sts get-caller-identity`",
  sendEvent: jest.fn(),
  ...over,
});

const fnCall = (name: string, args: Record<string, unknown>, callId = `call_${Math.random().toString(36).slice(2, 8)}`) => ({
  callId,
  name,
  arguments: JSON.stringify(args),
});

/** Every image part a vision request actually carried. */
const imagesInCall = (callIndex: number): any[] => {
  const input = mockVisionChat.mock.calls[callIndex]?.[0]?.input as any[] | undefined;
  if (!input) return [];
  return input.flatMap((item: any) =>
    Array.isArray(item?.content) ? item.content.filter((c: any) => c?.type === "input_image") : [],
  );
};

/** The text parts of a vision request, for asserting what the model was told. */
const textsInCall = (callIndex: number): string[] => {
  const input = mockVisionChat.mock.calls[callIndex]?.[0]?.input as any[] | undefined;
  if (!input) return [];
  return input.flatMap((item: any) =>
    Array.isArray(item?.content)
      ? item.content.filter((c: any) => c?.type === "input_text").map((c: any) => c.text)
      : [],
  );
};

const dispatchedMethods = () => mockDispatch.mock.calls.map((c) => c[1]);

beforeEach(() => {
  jest.clearAllMocks();
  mockVisionConfigured.mockReturnValue(true);
  mockIsOnline.mockReturnValue(true);
  mockListAgents.mockResolvedValue([agentRow()]);
  mockAcquireLock.mockResolvedValue("lock-token-cc8f290b");
  mockDispatch.mockImplementation(async (_agentId: string, method: string) => {
    if (method === "computer_screenshot") return { ...RICH };
    return { ok: true };
  });
});

/* ────────────────────────────────────────────────────────────────────────────
 * PART 1 — THE WRAP-UP MUST CARRY A PICTURE (symptom 1)
 * ──────────────────────────────────────────────────────────────────────────── */

describe("cc8f290b (1) — a forced wrap-up sees the screen it is asked about", () => {
  it("the wrap-up request carries the CURRENT frame as an image part, not zero parts", async () => {
    // Step cap reached with a model that keeps acting and never finishes: drive
    // it to the wrap-up with maxSteps, the same way a real 12-step run ends.
    mockVisionChat.mockResolvedValue({
      output: [
        {
          type: "function_call",
          call_id: "call_x",
          name: "screenshot",
          arguments: "{}",
        },
      ],
      functionCalls: [fnCall("screenshot", {}, "call_x")],
      text: "",
    });
    // The LAST call is the forced wrap-up.
    await runComputerAgentSession(baseInput({ maxSteps: 2 }) as any);

    const lastCall = mockVisionChat.mock.calls.length - 1;
    const images = imagesInCall(lastCall);
    // THE RED-FIRST ASSERTION: pre-fix this is 0 — every image stripped, a
    // text-only request asking "summarize what you saw".
    expect(images.length).toBe(1);
    expect(String(images[0].image_url)).toMatch(/^data:image\/jpeg;base64,/);
  });

  it("the wrap-up names the pixel space of the attached frame (so click coords stay meaningful)", async () => {
    mockVisionChat.mockResolvedValue({
      output: [{ type: "function_call", call_id: "call_x", name: "screenshot", arguments: "{}" }],
      functionCalls: [fnCall("screenshot", {}, "call_x")],
      text: "",
    });
    await runComputerAgentSession(baseInput({ maxSteps: 2 }) as any);

    const lastCall = mockVisionChat.mock.calls.length - 1;
    // The geometry must ride the WRAP-UP INSTRUCTION ITSELF. Asserting on the
    // whole request would pass pre-fix: the per-action captions already say
    // "(1568×882 px …)", so a loose match cannot tell the fix from the defect.
    const wrapInstruction = textsInCall(lastCall).find((t) => t.includes("Answer the ORIGINAL task now")) ?? "";
    expect(wrapInstruction).toContain("1568×882");
    expect(wrapInstruction).toContain("CURRENT screen is attached");
  });

  it("history frames stay STRIPPED — the fix re-attaches the newest, it does not re-send history", async () => {
    mockVisionChat.mockResolvedValue({
      output: [{ type: "function_call", call_id: "call_x", name: "screenshot", arguments: "{}" }],
      functionCalls: [fnCall("screenshot", {}, "call_x")],
      text: "",
    });
    await runComputerAgentSession(baseInput({ maxSteps: 3 }) as any);

    const lastCall = mockVisionChat.mock.calls.length - 1;
    // Exactly one image: the current frame. The context discipline that made
    // stripOlderImages necessary (payload size, grounding on the current
    // screen) must survive the fix.
    expect(imagesInCall(lastCall).length).toBe(1);
    const texts = textsInCall(lastCall).join("\n");
    expect(texts).toContain("[earlier frame dropped to save context");
  });

  it("with NO frame available the wrap-up says so — it never invites a description of an unseen screen", async () => {
    // Adversarial review finding #3: the first cut of this test was VACUOUS.
    // `lastShotB64` is seeded at session start and never cleared, so a mock that
    // fails LATER captures still leaves `wrapFrame` truthy — the with-frame
    // branch ran and the regex's second alternative matched. `lastShotB64` is a
    // local, so the no-frame branch cannot be reached through the public API at
    // all: it is a DEFENSIVE branch. Test it where it lives — the pure
    // instruction builder — and assert the positive string, not an alternative.
    expect(wrapUpInstruction({ taskLine: "do the thing", frameGeometry: "", hasFrame: false })).toContain(
      "NO FRAME COULD BE CAPTURED THIS RUN",
    );
    expect(wrapUpInstruction({ taskLine: "do the thing", frameGeometry: "", hasFrame: false })).not.toContain(
      "CURRENT screen is attached",
    );
    // And the with-frame branch names the pixel space the incident reported.
    expect(wrapUpInstruction({ taskLine: "do the thing", frameGeometry: "1568×882", hasFrame: true })).toContain(
      "CURRENT screen is attached (1568×882",
    );
  });

  it("the loop's own wrap-up instruction is the builder's output — the two cannot drift", async () => {
    // Pins the WIRING, not just the leaf (the final-frame-claim.ts lesson: a
    // tested verdict re-typed by its caller is not pinned).
    mockVisionChat.mockResolvedValue({
      output: [{ type: "function_call", call_id: "call_x", name: "screenshot", arguments: "{}" }],
      functionCalls: [fnCall("screenshot", {}, "call_x")],
      text: "",
    });
    const input = baseInput({ maxSteps: 2 });
    await runComputerAgentSession(input as any);

    const lastCall = mockVisionChat.mock.calls.length - 1;
    const wrapInstruction = textsInCall(lastCall).find((t) => t.includes("Answer the ORIGINAL task now")) ?? "";
    expect(wrapInstruction).toBe(
      wrapUpInstruction({ taskLine: String(input.message), frameGeometry: "1568×882", hasFrame: true }),
    );
  });
});

/* ────────────────────────────────────────────────────────────────────────────
 * PART 2 — CAPTURED vs DELIVERED (the accounting that makes the class visible)
 * ──────────────────────────────────────────────────────────────────────────── */

describe("cc8f290b (2) — the envelope reports DELIVERED frames beside captured ones", () => {
  it("counts every vision call and the ones that carried an image", async () => {
    // Wave 3D: identical consecutive frames are now deduped in the model input
    // (a text placeholder, no input_image) by design — this accounting test
    // wants every call to legitimately carry an image, so the screen CHANGES
    // on each capture.
    let shot = 0;
    mockDispatch.mockImplementation(async (_agentId: string, method: string) => {
      if (method === "computer_screenshot") {
        shot += 1;
        return { ...RICH, screenshotBase64: `RnJhbWU${shot}`.repeat(46000) };
      }
      return { ok: true };
    });
    mockVisionChat.mockResolvedValue({
      output: [{ type: "function_call", call_id: "call_x", name: "screenshot", arguments: "{}" }],
      functionCalls: [fnCall("screenshot", {}, "call_x")],
      text: "",
    });
    const r = await runComputerAgentSession(baseInput({ maxSteps: 2 }) as any);

    const h = r.harness!;
    expect(h.visionCalls).toBe(mockVisionChat.mock.calls.length);
    // Post-fix the wrap-up carries an image, so EVERY call did.
    expect(h.visionCallsWithImage).toBe(h.visionCalls);
    // And the captured count still describes captures.
    expect(r.frameProvenance!.frames).toBeGreaterThan(0);
  });
});

/* ────────────────────────────────────────────────────────────────────────────
 * PART 3 — REFUSED vs NEVER-ARMED (symptom 2, the dangerous ambiguity)
 * ──────────────────────────────────────────────────────────────────────────── */

describe("cc8f290b (3) — the verdict distinguishes a policy refusal from dead input", () => {
  it("an observe-only run that emitted input actions reports refusals, not a silent zero", async () => {
    // The model TRIES to type (what the incident's sub-agent claimed it did);
    // the gate refuses it before dispatch.
    mockVisionChat.mockResolvedValue({
      output: [
        { type: "function_call", call_id: "call_t", name: "type", arguments: JSON.stringify({ text: "aws sts get-caller-identity" }) },
      ],
      functionCalls: [fnCall("type", { text: "aws sts get-caller-identity" }, "call_t")],
      text: "",
    });
    const r = await runComputerAgentSession(baseInput({ inputMode: "observe", maxSteps: 2 }) as any);

    expect(r.input).toBeDefined();
    expect(r.input!.refused).toBeGreaterThan(0);
    expect(r.input!.kind).toBe("refused_owner_active");
    // The refusal really was a refusal — the input vocabulary never reached the device.
    expect(dispatchedMethods()).not.toContain("computer_type");
  });

  it("a run where the model never attempted input reports none_attempted — never a fake failure", async () => {
    mockVisionChat.mockResolvedValueOnce({
      output: [{ type: "message", content: [{ type: "output_text", text: "nothing to do" }] }],
      functionCalls: [],
      text: "nothing to do",
    });
    const r = await runComputerAgentSession(baseInput({}) as any);
    expect(r.input!.kind).toBe("none_attempted");
    expect(r.input!.dispatched).toBe(0);
    expect(r.input!.refused).toBe(0);
  });
});

/* ────────────────────────────────────────────────────────────────────────────
 * PART 4 — THE PURE LEAF (provable by running it)
 * ──────────────────────────────────────────────────────────────────────────── */

describe("cc8f290b — inputVerdict leaf: the closed vocabulary and its rankings", () => {
  const KIND = (f: any): InputVerdictKind => inputVerdict(f).kind;

  it("a refusal outranks a proven probe — a refused ACTION is never reported as delivered", () => {
    // Input that landed BEFORE the owner sat down does not make a later refused
    // action delivered. This is the conservative reading the ticket demands.
    expect(KIND({ dispatched: 2, refused: 1, inputProven: true })).toBe("refused_owner_active");
  });

  it("dispatched without evidence is UNPROVEN, never success", () => {
    expect(KIND({ dispatched: 3, refused: 0, inputProven: false, frontmostChanges: 0 })).toBe("unproven");
  });

  it("a proven probe alone reports proven", () => {
    expect(KIND({ dispatched: 3, refused: 0, inputProven: true })).toBe("proven");
    // A frontmost change on a byte-identical frame is positive evidence too.
    expect(KIND({ dispatched: 1, refused: 0, inputProven: false, frontmostChanges: 1 })).toBe("proven");
  });

  it("nothing asked of the device is none_attempted — an unmeasured negative is not a failure", () => {
    expect(KIND({})).toBe("none_attempted");
    expect(KIND(null)).toBe("none_attempted");
    expect(inputVerdict(undefined)).toEqual({ kind: "none_attempted", dispatched: 0, refused: 0 });
  });

  it("blocks claims for exactly the three states where keystrokes may never have landed", () => {
    expect(inputVerdictBlocksClaims(inputVerdict({ refused: 1 }))).toBe(true);
    expect(inputVerdictBlocksClaims(inputVerdict({ refused: 1, gateCause: "camera_only" }))).toBe(true);
    expect(inputVerdictBlocksClaims(inputVerdict({ dispatched: 2 }))).toBe(true);
    expect(inputVerdictBlocksClaims(inputVerdict({ inputProven: true }))).toBe(false);
    expect(inputVerdictBlocksClaims(inputVerdict({}))).toBe(false);
  });

  it("a CAMERA-ONLY refusal is never reported as an owner-presence refusal (review finding B1)", () => {
    // Both refuse at the same dispatch gate, but a camera-only session was
    // spawned without input on purpose and will refuse for its whole life;
    // telling a lane "the owner was active" would send it to wait out a gate
    // that never lifts.
    const camera = inputVerdict({ refused: 3, gateCause: "camera_only" });
    expect(camera.kind).toBe("refused_camera_only");
    expect(renderInputVerdict(camera)).toContain("camera-only session");
    expect(renderInputVerdict(camera)).not.toContain("owner active");
    // The owner-driven reading is unchanged and still names the owner.
    const owner = inputVerdict({ refused: 3, gateCause: "owner_active" });
    expect(owner.kind).toBe("refused_owner_active");
    expect(renderInputVerdict(owner)).toContain("owner active");
  });

  it("renderInputVerdict states the LIMIT of a probe pass — it is no receipt for dispatched keystrokes", () => {
    const s = renderInputVerdict(inputVerdict({ dispatched: 4, inputProven: true }));
    expect(s).toContain("proven");
    expect(s).toContain("4 dispatched actions had no separate delivery evidence");
  });

  it("renders the two dangerous states LOUD and the safe ones silent", () => {
    expect(renderInputVerdict(inputVerdict({ refused: 2 }))).toContain("REFUSED (owner active");
    expect(renderInputVerdict(inputVerdict({ refused: 2 }))).toContain("NOT armed for this run");
    expect(renderInputVerdict(inputVerdict({ dispatched: 2 }))).toContain("unproven");
    expect(renderInputVerdict(inputVerdict({ dispatched: 1, inputProven: true }))).toContain("proven");
    // A camera-only report stays byte-identical to the historical header.
    expect(renderInputVerdict(inputVerdict({}))).toBe("");
  });

  it("the refused rendering says how many were dispatched before the gate — the mixed case is stated, not hidden", () => {
    const s = renderInputVerdict(inputVerdict({ dispatched: 3, refused: 2 }));
    expect(s).toContain("2 actions never dispatched");
    expect(s).toContain("3 dispatched before the gate");
  });

  it("garbage counts resolve to zero instead of NaN leaking into the header", () => {
    const v = inputVerdict({ dispatched: NaN as any, refused: -4 as any });
    expect(v.dispatched).toBe(0);
    expect(v.refused).toBe(0);
    expect(v.kind).toBe("none_attempted");
  });
});
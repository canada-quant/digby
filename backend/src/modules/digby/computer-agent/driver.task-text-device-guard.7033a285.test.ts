/**
 * Ticket 7033a285 (bug_report, 2026-12-11) — the computer_task DEVICE MISMATCH
 * header named sibling devices the task text never mentioned.
 *
 * The live false positive (run ct_a0d7b3f86bad3141, project supervisor chat
 * 5c3f302e): a read-only screen check whose task text named ONLY
 * 'example-lab-node-mbp-3', with the explicit param device: 'example-lab-node-mbp-3',
 * printed "DEVICE MISMATCH — the task text named 'example-lab-node-mbp-1',
 * 'home-owner-mbp', 'example-lab-node-mbp-2' …". None of those labels appears in the
 * text. Root cause: detectNamedDevices' WORD-AS-HINT pass tokenizes the prose
 * and substring-matches each word against every paired label — the driven
 * label's OWN tokens (lab / node / mbp) fan out to its near-identical
 * siblings, so naming ONE device reads as naming the whole family.
 *
 * The fix has two layers, both pinned here:
 *  1. tokens consumed by an exact whole-identifier mention (Pass 1) no longer
 *     fan out as fuzzy hints — naming one label never names its siblings
 *     (this also repairs the auto-bind / multi-name-refusal paths, which
 *     shared the same extractor);
 *  2. the MISMATCH disclosure (taskTextNamesOtherThanParam) is computed from
 *     EXACT whole-identifier mentions only (the ticket's EXPECTED contract):
 *     a fuzzy hint word alone never cries mismatch.
 *
 * DETECTOR-RECALL REPLAY: the prior guard's (ticket d427c381) true positives
 * are replayed below and must STILL fire — a genuine mismatch, the prose-only
 * auto-bind, and the multi-name refusal.
 */

jest.mock("../imessage/imessage.service", () => ({
  listAgents: jest.fn(),
  agentDisplayName: (a: any) => a?.label || a?.deviceName || "Mac",
  isOnline: jest.fn(() => true),
}));
jest.mock("../imessage/agent-link", () => ({
  agentBroker: { dispatch: jest.fn() },
}));
jest.mock("../../../utils/logger", () => ({
  __esModule: true,
  default: { info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() },
}));
jest.mock("../../../config/database", () => ({ __esModule: true, default: {} }));
jest.mock("../../../config/redis", () => ({ __esModule: true, default: {} }));
jest.mock("../../../config/env", () => ({ __esModule: true, default: {} }));
jest.mock("../mcp-search", () => ({ callMcpTool: jest.fn(), webToolsDegraded: jest.fn(() => false) }));

import { listAgents } from "../imessage/imessage.service";
import { detectNamedDevices, detectExactNamedDevices, selectComputerDriver } from "./driver";
import { formatComputerTaskToolResult } from "../tool-executor";

const mockListAgents = listAgents as jest.Mock;

const row = (over: Record<string, unknown> = {}) => ({
  id: "agent-1",
  userId: "user-1",
  label: "example-lab-node-mbp-1",
  deviceId: "device-1",
  deviceName: "mbp-1.local",
  isDefault: false,
  agentVersion: "0.9.40",
  lastSeenAt: new Date(),
  ...over,
});

// The ticket's exact five-device fleet.
const TICKET_FLEET = () => [
  row({ id: "agent-mbp1", label: "example-lab-node-mbp-1", deviceName: "mbp-1.local", deviceId: "device-mbp1" }),
  row({ id: "agent-home", label: "home-owner-mbp", deviceName: "home-owner-mbp.local", deviceId: "device-home" }),
  row({ id: "agent-mini", label: "home-mac-mini", deviceName: "home-mac-mini.local", deviceId: "device-mini", isDefault: true }),
  row({ id: "agent-mbp2", label: "example-lab-node-mbp-2", deviceName: "mbp-2.local", deviceId: "device-mbp2" }),
  row({ id: "agent-mbp3", label: "example-lab-node-mbp-3", deviceName: "mbp-3.local", deviceId: "device-mbp3" }),
];

// The ticket's task text, verbatim (names ONLY example-lab-node-mbp-3).
const TICKET_TASK =
  'READ-ONLY screen check on the paired Mac labeled "example-lab-node-mbp-3". Do NOT click, type, press any key, open or close anything, launch anything, or change any setting - look only. Take a screenshot of the current screen and report exactly what the latest frame shows: (1) Is this Mac at the login / "Enter Password" window, a lock or screensaver, or a logged-in desktop? (2) If it is a logged-in desktop: which app is frontmost, and is any game or simulator window visible? (3) Any menu-bar clock time visible in the frame. If the screen cannot be captured, say so and quote the exact error text. Keep it to 1-2 screenshots and stop.';

// The d427c381 incident fleet + text, for the recall replays.
const INCIDENT_FLEET = () => [
  row({ id: "agent-mini", label: "example-tailnet-peer", deviceName: "mini.local", deviceId: "device-mini", isDefault: true }),
  row({ id: "agent-mbp", label: "example-lab-node-mbp1", deviceName: "mbp-1.local", deviceId: "device-mbp" }),
];
const INCIDENT_TASK = "Check the menu bar on example-lab-node-mbp1 — is capture healthy?";

const nameOfId = (fleet: Array<{ id: string; label: string }>, id: string) => fleet.find((d) => d.id === id)!.label;

beforeEach(() => {
  jest.clearAllMocks();
  mockListAgents.mockResolvedValue(TICKET_FLEET());
});

describe("ticket 7033a285 — the sibling-label false positive (mishap replay)", () => {
  it("the ticket text names ONLY the driven label: detectNamedDevices returns exactly that one device", () => {
    const named = detectNamedDevices(TICKET_TASK, TICKET_FLEET());
    expect(named.map((d: any) => d.id)).toEqual(["agent-mbp3"]);
  });

  it("explicit param + ticket text → the pinned Mac drives, NO mismatch flag (the live header's three phantom names must not exist)", async () => {
    const sel = await selectComputerDriver("user-1", "example-lab-node-mbp-3", TICKET_TASK);
    expect(sel.driver).not.toBeNull();
    expect(sel.agentId).toBe("agent-mbp3");
    expect(sel.device).toBe("example-lab-node-mbp-3");
    expect(sel.taskTextNamesOtherThanParam).toBeUndefined();
    expect(sel.deviceAutoBound).toBeUndefined();
  });

  it("the rendered header carries the device line but NO 'DEVICE MISMATCH' (end-to-end through the selection's flags, as computer-loop threads them)", async () => {
    const sel = await selectComputerDriver("user-1", "example-lab-node-mbp-3", TICKET_TASK);
    const header = formatComputerTaskToolResult({
      finalResponse: "The screen shows the login window.",
      elapsed: 1000,
      steps: 2,
      localStatus: "connected (Mac app v0.9.40)",
      device: sel.device,
      ...(sel.deviceAutoBound ? { deviceAutoBound: true, taskTextNamedDevices: sel.taskTextNamedDevices } : {}),
      ...(sel.taskTextNamesOtherThanParam ? { taskTextNamesOtherThanParam: sel.taskTextNamesOtherThanParam } : {}),
    } as any);
    expect(header).toContain("device: example-lab-node-mbp-3");
    expect(header).not.toContain("DEVICE MISMATCH");
    expect(header).not.toContain("example-lab-node-mbp-1");
    expect(header).not.toContain("home-owner-mbp");
    expect(header).not.toContain("example-lab-node-mbp-2");
  });

  it("param OMITTED + ticket text → auto-bind to the named Mac, never a spurious multi-name refusal (the same fanout broke this path too)", async () => {
    const sel = await selectComputerDriver("user-1", undefined, TICKET_TASK);
    expect(sel.driver).not.toBeNull();
    expect(sel.agentId).toBe("agent-mbp3");
    expect(sel.deviceAutoBound).toBe(true);
    expect(sel.taskTextNamedDevices).toEqual(["example-lab-node-mbp-3"]);
    expect(sel.status).not.toContain("several paired devices");
  });

  it("a task naming NO device label prints no mismatch line (control)", async () => {
    const sel = await selectComputerDriver(
      "user-1",
      "example-lab-node-mbp-3",
      "Take a screenshot of the current screen and report exactly what is visible.",
    );
    expect(sel.agentId).toBe("agent-mbp3");
    expect(sel.taskTextNamesOtherThanParam).toBeUndefined();
  });

  it("case-insensitive exact mention of the driven label still counts as naming ONLY it", async () => {
    const sel = await selectComputerDriver("user-1", "example-lab-node-mbp-3", "Look at EXAMPLE-LAB-NODE-MBP-3 and report the clock.");
    expect(sel.agentId).toBe("agent-mbp3");
    expect(sel.taskTextNamesOtherThanParam).toBeUndefined();
  });

  it("a normalized (space-separated) spelling of the driven label does not fan its tokens out to siblings", async () => {
    const sel = await selectComputerDriver("user-1", "example-lab-node-mbp-3", "check example lab node mbp 3 and report the clock");
    expect(sel.agentId).toBe("agent-mbp3");
    expect(sel.taskTextNamesOtherThanParam).toBeUndefined();
    expect(detectNamedDevices("check example lab node mbp 3 and report the clock", TICKET_FLEET()).map((d: any) => d.id)).toEqual(["agent-mbp3"]);
  });

  it("the EXPECTED contract: a fuzzy hint word for another device (no exact full label) never cries MISMATCH", async () => {
    // 'mini' hint-resolves to home-mac-mini for auto-bind purposes, but the
    // text contains no exact whole identifier of it — the mismatch line must
    // stay silent (ticket EXPECTED: exact full label, not the driven device).
    const sel = await selectComputerDriver("user-1", "example-lab-node-mbp-3", "check example-lab-node-mbp-3; is the mini online?");
    expect(sel.agentId).toBe("agent-mbp3");
    expect(sel.taskTextNamesOtherThanParam).toBeUndefined();
  });

  it("reviewer F1 (7033a285 review): sentence punctuation between words is NOT a label mention — 'Mac? OS' / 'Mac. OS' never name the paired label 'Mac OS'", async () => {
    const twoWordFleet = [
      row({ id: "agent-office", label: "Office Box", deviceName: "office-box.local", deviceId: "device-office", isDefault: true }),
      row({ id: "agent-macos", label: "Mac OS", deviceName: "mac-os.local", deviceId: "device-macos" }),
    ];
    mockListAgents.mockResolvedValue(twoWordFleet);
    for (const prose of ["Is this a Mac? OS details are visible.", "Is this a Mac. OS details are visible.", "Is this a Mac, OS details are visible."]) {
      const sel = await selectComputerDriver("user-1", "Office Box", prose);
      expect(sel.agentId).toBe("agent-office");
      expect(sel.taskTextNamesOtherThanParam).toBeUndefined();
      expect(detectExactNamedDevices(prose, twoWordFleet).map((d: any) => d.id)).toEqual([]);
    }
    // The genuine space-separated spelling of the full label STILL names it.
    expect(detectExactNamedDevices("check Mac OS now", twoWordFleet).map((d: any) => d.id)).toEqual(["agent-macos"]);
  });

  it("reviewer F2 (7033a285 review): adjacent repeated mentions of the driven label are ALL masked — no spurious multi-name refusal, no sibling fanout", async () => {
    const sel = await selectComputerDriver("user-1", undefined, "check example-lab-node-mbp-3 example-lab-node-mbp-3");
    expect(sel.driver).not.toBeNull();
    expect(sel.agentId).toBe("agent-mbp3");
    expect(sel.deviceAutoBound).toBe(true);
    expect(sel.taskTextNamedDevices).toEqual(["example-lab-node-mbp-3"]);
    expect(detectNamedDevices("check example-lab-node-mbp-3 example-lab-node-mbp-3", TICKET_FLEET()).map((d: any) => d.id)).toEqual(["agent-mbp3"]);
    // Comma-separated repetition (already masked pre-repair) stays masked.
    expect(detectNamedDevices("check example-lab-node-mbp-3, example-lab-node-mbp-3", TICKET_FLEET()).map((d: any) => d.id)).toEqual(["agent-mbp3"]);
    // Explicit param + adjacent repeats → no mismatch either.
    const sel2 = await selectComputerDriver("user-1", "example-lab-node-mbp-3", "check example-lab-node-mbp-3 example-lab-node-mbp-3");
    expect(sel2.taskTextNamesOtherThanParam).toBeUndefined();
  });

  it("review R1 (conductor round 2): a label's own punctuation is part of its name — 'foo(bar)', 'foo+bar', \"Owner's Mac\" in a sentence are EXACT mentions", async () => {
    const fleet = [
      row({ id: "agent-a", label: "foo(bar)", deviceName: "foo-bar.local", deviceId: "device-a", isDefault: true }),
      row({ id: "agent-b", label: "foo+bar", deviceName: "foo-plus.local", deviceId: "device-b" }),
      row({ id: "agent-c", label: "Owner's Mac", deviceName: "home-owner-mac.local", deviceId: "device-c" }),
    ];
    mockListAgents.mockResolvedValue(fleet);
    for (const [prose, id] of [["Please check foo(bar) first", "agent-a"], ["please check foo+bar first", "agent-b"], ["please check Owner's Mac first", "agent-c"]] as const) {
      expect(detectExactNamedDevices(prose, fleet).map((d: any) => d.id)).toEqual([id]);
      const sel = await selectComputerDriver("user-1", "foo(bar)", prose);
      expect(sel.taskTextNamesOtherThanParam).toEqual(prose.includes("foo(bar)") ? undefined : [fleet.find((d: any) => d.id === id)!.label]);
    }
  });

  it("review R1 (conductor round 2): a label with other punctuation has NO token form — the label 'C++' never matches a bare 'C'", async () => {
    const fleet = [
      row({ id: "agent-cpp", label: "C++", deviceName: "cpp-box.local", deviceId: "device-cpp", isDefault: true }),
    ];
    mockListAgents.mockResolvedValue(fleet);
    expect(detectExactNamedDevices("the C drive is full", fleet)).toEqual([]);
    expect(detectExactNamedDevices("rebuild in C++ today", fleet).map((d: any) => d.id)).toEqual(["agent-cpp"]);
    const sel = await selectComputerDriver("user-1", "C++", "the C drive is full");
    expect(sel.taskTextNamesOtherThanParam).toBeUndefined();
  });

  it("review R2 (conductor round 2): a compact spelling is recognised inside a sentence, not only as the whole task text", () => {
    const fleet = [
      row({ id: "agent-1", label: "example-lab-node-mbp-1", deviceName: "mbp-1.local", deviceId: "device-1", isDefault: true }),
      row({ id: "agent-2", label: "example-lab-node-mbp-11", deviceName: "mbp-11.local", deviceId: "device-2" }),
    ];
    expect(detectExactNamedDevices("examplelabnodembp1", fleet).map((d: any) => d.id)).toEqual(["agent-1"]);
    expect(detectExactNamedDevices("check examplelabnodembp1 now", fleet).map((d: any) => d.id)).toEqual(["agent-1"]);
    expect(detectExactNamedDevices("Check EXAMPLELABNODEMBP1 now", fleet).map((d: any) => d.id)).toEqual(["agent-1"]);
    // Not a whole word → no mention; the longer compact label names only itself.
    expect(detectExactNamedDevices("check xexamplelabnodembp1y now", fleet)).toEqual([]);
    expect(detectExactNamedDevices("check examplelabnodembp11 now", fleet).map((d: any) => d.id)).toEqual(["agent-2"]);
  });

  it("review R3 (conductor round 2): a label that is a separator-delimited PREFIX of another label does not match inside it", async () => {
    const fleet = [
      row({ id: "agent-mb", label: "MacBook", deviceName: "macbook.local", deviceId: "device-mb", isDefault: true }),
      row({ id: "agent-mbp", label: "MacBook-Pro", deviceName: "macbook-pro.local", deviceId: "device-mbp" }),
    ];
    mockListAgents.mockResolvedValue(fleet);
    expect(detectExactNamedDevices("check MacBook-Pro now", fleet).map((d: any) => d.id)).toEqual(["agent-mbp"]);
    expect(detectNamedDevices("check MacBook-Pro now", fleet).map((d: any) => d.id)).toEqual(["agent-mbp"]);
    const sel = await selectComputerDriver("user-1", "MacBook-Pro", "check MacBook-Pro now");
    expect(sel.agentId).toBe("agent-mbp");
    expect(sel.taskTextNamesOtherThanParam).toBeUndefined();
    // The short label on its own, and both named, still read correctly.
    expect(detectExactNamedDevices("check MacBook now", fleet).map((d: any) => d.id)).toEqual(["agent-mb"]);
    expect(detectExactNamedDevices("check MacBook then MacBook-Pro", fleet).map((d: any) => d.id)).toEqual(["agent-mb", "agent-mbp"]);
    const sel2 = await selectComputerDriver("user-1", "MacBook-Pro", "check MacBook now");
    expect(sel2.taskTextNamesOtherThanParam).toEqual(["MacBook"]);
  });

  it("review R5 (conductor round 3): a punctuated or space-containing label that ENDS a sentence is still a genuine mismatch", async () => {
    const fleet = [
      row({ id: "agent-office", label: "Office Box", deviceName: "office-box.local", deviceId: "device-office", isDefault: true }),
      row({ id: "agent-macos", label: "Mac OS", deviceName: "mac-os.local", deviceId: "device-macos" }),
      row({ id: "agent-c", label: "Owner's Mac", deviceName: "home-owner-mac.local", deviceId: "device-c" }),
      row({ id: "agent-d", label: "example-lab-node-mbp-3", deviceName: "mbp-3.local", deviceId: "device-d" }),
    ];
    mockListAgents.mockResolvedValue(fleet);
    for (const [prose, label] of [
      ["Check Mac OS. Take a screenshot now.", "Mac OS"],
      ["Check Mac OS! Take a screenshot now.", "Mac OS"],
      ["Check Owner's Mac. Take a screenshot now.", "Owner's Mac"],
      ["Check example-lab-node-mbp-3. Take a screenshot now.", "example-lab-node-mbp-3"],
    ] as const) {
      expect(detectExactNamedDevices(prose, fleet).map((d: any) => d.label)).toEqual([label]);
      const sel = await selectComputerDriver("user-1", "Office Box", prose);
      expect(sel.taskTextNamesOtherThanParam).toEqual([label]);
    }
    // Control: naming only the driven label, sentence-final, stays clean.
    const clean = await selectComputerDriver("user-1", "Office Box", "Check Office Box. Take a screenshot now.");
    expect(clean.taskTextNamesOtherThanParam).toBeUndefined();
  });

  it("review R4 (conductor round 3): a compact Pass-1 match is masked before Pass 2 — it names ONE device, never a sibling", async () => {
    const fleet = [
      row({ id: "agent-1", label: "example-lab-node-mbp-1", deviceName: "mbp-1.local", deviceId: "device-1" }),
      row({ id: "agent-2", label: "example-lab-node-mbp-11", deviceName: "mbp-11.local", deviceId: "device-2", isDefault: true }),
    ];
    mockListAgents.mockResolvedValue(fleet);
    expect(detectNamedDevices("check examplelabnodembp1 now", fleet).map((d: any) => d.id)).toEqual(["agent-1"]);
    expect(detectNamedDevices("check EXAMPLELABNODEMBP1, then stop (examplelabnodembp1)", fleet).map((d: any) => d.id)).toEqual(["agent-1"]);
    const sel = await selectComputerDriver("user-1", undefined, "check examplelabnodembp1 now");
    expect(sel.driver).not.toBeNull();
    expect(sel.agentId).toBe("agent-1");
    expect(sel.deviceAutoBound).toBe(true);
    const sel2 = await selectComputerDriver("user-1", "example-lab-node-mbp-1", "check examplelabnodembp11 now");
    expect(sel2.taskTextNamesOtherThanParam).toEqual(["example-lab-node-mbp-11"]);
  });

  it("review R6 (conductor round 3): the compact form is matched on the RAW word — sentence punctuation inside it is never stripped into a match", async () => {
    const fleet = [
      row({ id: "agent-office", label: "Office Box", deviceName: "office-box.local", deviceId: "device-office", isDefault: true }),
      row({ id: "agent-macos", label: "Mac OS", deviceName: "mac-os.local", deviceId: "device-macos" }),
      row({ id: "agent-cpp", label: "C++", deviceName: "cpp-box.local", deviceId: "device-cpp" }),
    ];
    mockListAgents.mockResolvedValue(fleet);
    // ('Mac.OS' with no space IS a separator spelling of the label, like 'home.owner.mbp.3'.)
    for (const prose of ["Is this a Mac?OS details are visible.", "Is this a Mac,OS details are visible."]) {
      expect(detectExactNamedDevices(prose, fleet)).toEqual([]);
      const sel = await selectComputerDriver("user-1", undefined, prose);
      expect(sel.agentId).toBe("agent-office");
      expect(sel.deviceAutoBound).toBeUndefined();
    }
    expect(detectExactNamedDevices("rebuild in C++ today", fleet).map((d: any) => d.id)).toEqual(["agent-cpp"]);
    expect(detectExactNamedDevices("the C+ drive is full", fleet)).toEqual([]);
  });

  describe("conductor round 4: a device identifier inside a URL / path token never names a device", () => {
    const fleet = () => [
      row({ id: "agent-home", label: "home-owner-mbp", deviceName: "home-owner-mbp.local", deviceId: "device-home" }),
      row({ id: "agent-mini", label: "example-tailnet-peer", deviceName: "mini.local", deviceId: "device-mini", isDefault: true }),
    ];
    const PATH_TASKS = [
      "Open https://example.test/exampletailnetpeer/status",
      "Open https://example.test/example.tailnet.peer/status",
      "Open C:\\tmp\\exampletailnetpeer\\status",
      "Open C:\\tmp\\example.tailnet.peer\\status",
      "Open https://example.test/example-tailnet-peer/status",
      "Open https://example.test/home_owner_mac_mini/status",
    ];
    it.each(PATH_TASKS)("detectNamedDevices names nothing for %s", (task) => {
      expect(detectNamedDevices(task, fleet())).toEqual([]);
      expect(detectExactNamedDevices(task, fleet())).toEqual([]);
    });

    it.each(PATH_TASKS)("param omitted → nothing is auto-bound from the path token (%s)", async (task) => {
      // conductor round 5: the DEFAULT is a third device (Office Box), so a
      // wrong-default shape cannot pass vacuously by naming the mini.
      mockListAgents.mockResolvedValue([
        row({ id: "agent-office", label: "Office Box", deviceName: "office-box.local", deviceId: "device-office", isDefault: true }),
        ...fleet().filter((d) => !d.isDefault),
      ]);
      const sel = await selectComputerDriver("user-1", undefined, task);
      expect(sel.taskTextNamedDevices ?? []).toEqual([]);
      expect(sel.deviceAutoBound).not.toBe(true);
      expect(sel.agentId).toBe("agent-office");
    });

    describe("conductor round 5: ADDRESS-AWARE (query / percent-encoded / host name no device; prose still names)", () => {
      const fleet = () => [
        row({ id: "agent-office", label: "Office Box", deviceName: "office-box.local", deviceId: "device-office", isDefault: true }),
        row({ id: "agent-mini", label: "example-tailnet-peer", deviceName: "mini.local", deviceId: "device-mini" }),
      ];
      const ADDRESS_TASKS = [
        "Open ?next=example-tailnet-peer",
        "Open www.example.test?next=example-tailnet-peer",
        "Open exampletailnetpeer%2Fstatus",
        "Open example-tailnet-peer%2Fstatus",
        "Open example-tailnet-peer.example.test/status",
        // review at b71cb831: scheme-less and relative address shapes
        "Open example.test/example-tailnet-peer",
        "Open example.test/exampletailnetpeer/status",
        "Open foo/example-tailnet-peer/status",
        // conductor review at b71cb831: one-slash, no-dot path
        "Open foo/example-tailnet-peer",
        "Open foo/mini.local",
        "Open 10.0.0.5/example-tailnet-peer/status",
        "Open ?example-tailnet-peer",
        "Open <https://example.test/example-tailnet-peer>",
        "Open \"https://example.test/example-tailnet-peer\"",
        "See [status](https://example.test/example-tailnet-peer \"the status page\")",
        "Mailto:example-tailnet-peer@example.test",
        "Open @example-tailnet-peer",
        "Open #example-tailnet-peer",
      ];
      it.each(ADDRESS_TASKS)("an address names NO device: %s", (task) => {
        expect(detectExactNamedDevices(task, fleet())).toEqual([]);
        expect(detectNamedDevices(task, fleet())).toEqual([]);
      });
      it.each(ADDRESS_TASKS)("param omitted → the default drives, nothing auto-bound: %s", async (task) => {
        mockListAgents.mockResolvedValue(fleet());
        const sel = await selectComputerDriver("user-1", undefined, task);
        expect(sel.taskTextNamedDevices ?? []).toEqual([]);
        expect(sel.deviceAutoBound).not.toBe(true);
        expect(sel.agentId).toBe("agent-office");
      });

      it("a Markdown link's VISIBLE text still names the device (the URL behind it does not)", () => {
        expect(detectNamedDevices("Check [example-tailnet-peer](https://x.test)", fleet()).map((d: any) => d.id)).toEqual(["agent-mini"]);
      });
      it("prose separated by punctuation still names every device listed", () => {
        expect(detectNamedDevices("Check example-tailnet-peer/Office Box", fleet()).map((d: any) => d.id)).toEqual(["agent-office", "agent-mini"]);
        expect(detectNamedDevices("Check example-tailnet-peer,8/10", fleet()).map((d: any) => d.id)).toEqual(["agent-mini"]);
      });
      it("omitted param + two devices separated by a slash → REFUSED with the list (no implicit pick)", async () => {
        mockListAgents.mockResolvedValue(fleet());
        const sel = await selectComputerDriver("user-1", undefined, "Check example-tailnet-peer/Office Box");
        expect(sel.driver).toBeNull();
        expect(sel.taskTextNamedDevices).toEqual(expect.arrayContaining(["Office Box", "example-tailnet-peer"]));
      });
    });

    describe("conductor round 6 (review at 76c6ed70): slash sides, Markdown titles, mid-token markers, bracketed paths", () => {
      const fleet = () => [
        row({ id: "agent-office", label: "Office Box", deviceName: "office-box.local", deviceId: "device-office", isDefault: true }),
        row({ id: "agent-mini", label: "example-tailnet-peer", deviceName: "mini.local", deviceId: "device-mini" }),
        row({ id: "agent-mbp", label: "MacBook Pro", deviceName: "macbook-pro.local", deviceId: "device-mbp" }),
        row({ id: "agent-long", label: "Long Office Cupboard Pro Max", deviceName: "office-box-pro-max.local", deviceId: "device-long" }),
      ];
      // [task, ids named by detectExactNamedDevices, ids named by detectNamedDevices]
      const PROSE: Array<[string, string[]]> = [
        ["on my Office Box/example-tailnet-peer window", ["agent-office", "agent-mini"]],
        ["Check example-tailnet-peer/Office Box", ["agent-office", "agent-mini"]],
        ["check example-tailnet-peer,mini.local/10", ["agent-mini"]],
        ["check example-tailnet-peer,8/10", ["agent-mini"]],
        ["rate example-tailnet-peer/10", ["agent-mini"]],
        ["rate mini.local/10", ["agent-mini"]],
        ["MacBook Pro,8/10", ["agent-mbp"]],
        ["MacBook Pro/10", ["agent-mbp"]],
        ["and/or km/h 8/10", []],
        ["on my example-tailnet-peer/Long Office Cupboard Pro Max screen", ["agent-mini", "agent-long"]],
        ["Long Office Cupboard Pro Max/example-tailnet-peer", ["agent-mini", "agent-long"]],
      ];
      const ADDRESSES: string[] = [
        "Open example-tailnet-peer/status in Safari",
        "Open Office Box/status in Finder",
        "Open foo/example-tailnet-peer",
        "Open foo/mini.local",
        'See [status](https://example.test "example-tailnet-peer")',
        "Open example.test?next=example-tailnet-peer in Safari",
        "Open example.test#example-tailnet-peer in Safari",
        "Mail owner@mini.local",
        "Open foo/(example-tailnet-peer) in Finder",
        "Open foo/[example-tailnet-peer] in Finder",
        "Open foo/(Office Box) in Finder",
        "Open foo/[Office Box] in Finder",
        "Open foo/agent-mini in Finder",
      ];
      it.each(PROSE)("prose %s names exactly %p through BOTH detectors", (task, ids) => {
        expect(detectExactNamedDevices(task, fleet()).map((d: any) => d.id)).toEqual(ids);
        expect(detectNamedDevices(task, fleet()).map((d: any) => d.id)).toEqual(ids);
      });
      it.each(PROSE)("prose, param omitted: %s", async (task, ids) => {
        mockListAgents.mockResolvedValue(fleet());
        const sel = await selectComputerDriver("user-1", undefined, task);
        expect(sel.taskTextNamedDevices ?? []).toEqual(ids.map((id) => nameOfId(fleet(), id)));
        if (ids.length === 1 && ids[0] !== "agent-office") {
          expect(sel.deviceAutoBound).toBe(true);
          expect(sel.agentId).toBe(ids[0]);
        } else if (ids.length > 1) {
          expect(sel.driver).toBeNull();
        } else {
          expect(sel.deviceAutoBound).not.toBe(true);
          expect(sel.agentId).toBe("agent-office");
        }
      });
      it.each(PROSE)("prose, pinned to MacBook Pro: %s", async (task, ids) => {
        mockListAgents.mockResolvedValue(fleet());
        const sel = await selectComputerDriver("user-1", "MacBook Pro", task);
        expect(sel.agentId).toBe("agent-mbp");
        // 'on my Office Box/example-tailnet-peer window' names neither driven device in the reverse case
        expect(sel.taskTextNamesOtherThanParam ?? []).toEqual(
          ids.filter((id) => id !== "agent-mbp").map((n) => nameOfId(fleet(), n)),
        );
      });
      it.each(ADDRESSES)("an address names NO device through BOTH detectors: %s", (task) => {
        expect(detectExactNamedDevices(task, fleet())).toEqual([]);
        expect(detectNamedDevices(task, fleet())).toEqual([]);
      });
      it.each(ADDRESSES)("address, param omitted → the default drives, nothing auto-bound: %s", async (task) => {
        mockListAgents.mockResolvedValue(fleet());
        const sel = await selectComputerDriver("user-1", undefined, task);
        expect(sel.taskTextNamedDevices ?? []).toEqual([]);
        expect(sel.deviceAutoBound).not.toBe(true);
        expect(sel.agentId).toBe("agent-office");
      });
      it.each(ADDRESSES)("address, pinned to MacBook Pro → drives it with NO false mismatch: %s", async (task) => {
        mockListAgents.mockResolvedValue(fleet());
        const sel = await selectComputerDriver("user-1", "MacBook Pro", task);
        expect(sel.agentId).toBe("agent-mbp");
        expect(sel.taskTextNamesOtherThanParam).toBeUndefined();
      });
    });

    describe("conductor round 5: WORD BOUNDARY — a label with spaces never matches inside / beside a longer paired label", () => {
      const fleet = () => [
        row({ id: "agent-office", label: "Office Box", deviceName: "office-box.local", deviceId: "device-office", isDefault: true }),
        row({ id: "agent-office2", label: "Office Box 2", deviceName: "office-box-2.local", deviceId: "device-office2" }),
        row({ id: "agent-macos", label: "Mac OS", deviceName: "mac-os.local", deviceId: "device-macos" }),
        row({ id: "agent-macosx", label: "Mac OS X", deviceName: "mac-os-x.local", deviceId: "device-macosx" }),
        row({ id: "agent-box", label: "Box", deviceName: "box.local", deviceId: "device-box" }),
      ];
      it("'Check Office Box 2 now' names ONLY Office Box 2", () => {
        expect(detectNamedDevices("Check Office Box 2 now", fleet()).map((d: any) => d.id)).toEqual(["agent-office2"]);
      });
      it("pinned to Office Box 2 → drives it, NO false mismatch naming Office Box", async () => {
        mockListAgents.mockResolvedValue(fleet());
        const sel = await selectComputerDriver("user-1", "Office Box 2", "Check Office Box 2 now");
        expect(sel.agentId).toBe("agent-office2");
        expect(sel.taskTextNamesOtherThanParam).toBeUndefined();
      });
      it("'Check Mac OS X' names ONLY Mac OS X; 'Check Office Box' names ONLY Office Box (never 'Box')", () => {
        expect(detectNamedDevices("Check Mac OS X", fleet()).map((d: any) => d.id)).toEqual(["agent-macosx"]);
        expect(detectNamedDevices("Check Office Box", fleet()).map((d: any) => d.id)).toEqual(["agent-office"]);
      });
      it("control: an ordinary sentence around the short label still names it", () => {
        expect(detectNamedDevices("Check Office Box now", fleet()).map((d: any) => d.id)).toEqual(["agent-office"]);
        expect(detectNamedDevices("Check Mac OS today", fleet()).map((d: any) => d.id)).toEqual(["agent-macos"]);
        expect(detectNamedDevices("Check the Box", fleet()).map((d: any) => d.id)).toEqual(["agent-box"]);
      });
    });

    it("control: the same spellings in PROSE still name the Mac (the guard is not weakened)", () => {
      expect(detectNamedDevices("open exampletailnetpeer status", fleet()).map((d: any) => d.id)).toEqual(["agent-mini"]);
      expect(detectNamedDevices("open example.tailnet.peer status", fleet()).map((d: any) => d.id)).toEqual(["agent-mini"]);
      expect(detectNamedDevices("open example-tailnet-peer status", fleet()).map((d: any) => d.id)).toEqual(["agent-mini"]);
    });
  });

  it("detectExactNamedDevices is Pass 1 only: whole identifiers, never shared tokens", () => {
    const fleet = TICKET_FLEET();
    expect(detectExactNamedDevices(TICKET_TASK, fleet).map((d: any) => d.id)).toEqual(["agent-mbp3"]);
    expect(detectExactNamedDevices("is the mbp online?", fleet)).toEqual([]);
    expect(detectExactNamedDevices("check home-owner-mbp too", fleet).map((d: any) => d.id)).toEqual(["agent-home"]);
    expect(detectExactNamedDevices("", fleet)).toEqual([]);
    expect(detectExactNamedDevices(TICKET_TASK, [])).toEqual([]);
  });

});

describe("DETECTOR-RECALL REPLAY — ticket d427c381 true positives STILL fire after the 7033a285 fix", () => {
  it("a GENUINE mismatch (prose names another device's exact label) still flags and renders LOUD", async () => {
    const sel = await selectComputerDriver("user-1", "example-lab-node-mbp-3", "check home-owner-mbp too");
    expect(sel.driver).not.toBeNull();
    expect(sel.agentId).toBe("agent-mbp3");
    expect(sel.taskTextNamesOtherThanParam).toEqual(["home-owner-mbp"]);
    const header = formatComputerTaskToolResult({
      finalResponse: "done",
      elapsed: 1,
      steps: 2,
      localStatus: "connected (Mac app v0.9.40)",
      device: sel.device,
      taskTextNamesOtherThanParam: sel.taskTextNamesOtherThanParam,
    } as any);
    expect(header).toContain("DEVICE MISMATCH");
    expect(header).toContain("the task text named 'home-owner-mbp'");
    expect(header).toContain("device: 'example-lab-node-mbp-3' was driven");
  });

  it("an exact sibling label in prose still flags the mismatch (only that sibling, never the whole family)", async () => {
    const sel = await selectComputerDriver("user-1", "example-lab-node-mbp-3", "look at example-lab-node-mbp-1 instead");
    expect(sel.taskTextNamesOtherThanParam).toEqual(["example-lab-node-mbp-1"]);
  });

  it("the d427c381 mishap: prose-only device name + omitted param → the NAMED Mac is auto-bound, never the default", async () => {
    mockListAgents.mockResolvedValue(INCIDENT_FLEET());
    const sel = await selectComputerDriver("user-1", undefined, INCIDENT_TASK);
    expect(sel.driver).not.toBeNull();
    expect(sel.agentId).toBe("agent-mbp");
    expect(sel.deviceAutoBound).toBe(true);
    expect(sel.taskTextNamedDevices).toEqual(["example-lab-node-mbp1"]);
  });

  it("several exact paired-device names + omitted param → REFUSED with the list", async () => {
    const sel = await selectComputerDriver("user-1", undefined, "Screenshot both example-lab-node-mbp-1 and home-owner-mbp.");
    expect(sel.driver).toBeNull();
    expect(sel.status).toContain("several paired devices");
    expect(sel.taskTextNamedDevices).toEqual(expect.arrayContaining(["example-lab-node-mbp-1", "home-owner-mbp"]));
  });

  it("the WORD-AS-HINT pass still names a device for auto-bind when NO exact identifier is present ('is the mbp online?')", () => {
    const named = detectNamedDevices("is the mbp online?", INCIDENT_FLEET());
    expect(named.map((d: any) => d.id)).toEqual(["agent-mbp"]);
  });
});

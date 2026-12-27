/**
 * Ticket f5e44851 (Part 1) — computer_task false DEVICE MISMATCH hardening.
 *
 * Pins:
 *  1. COMMON_NOUNS ("mac", "computer", "desktop", "laptop", "pc", "machine",
 *     "device", "primary") never false-fire detectExactNamedDevices / DEVICE MISMATCH.
 *  2. Separator-variant whitespaceNeighbors & span masking ("office lab mbp 3"
 *     vs sibling/stale "mbp-3").
 *  3. Duplicate rows sharing match.deviceName or match.deviceId never trigger
 *     DEVICE MISMATCH or spurious multi-device refusal.
 *  4. Driven device explicitly named alongside a secondary host ("on
 *     office-lab-mbp-3, SSH to office-lab-mbp-1") emits no false DEVICE MISMATCH,
 *     while genuine mismatch (prose names ONLY another device) STILL fires.
 *  5. maskAddresses blanks trailing-slash paths ("home-owner-mbp/"), 1-dot local
 *     hostnames ("foo.local" when not a paired deviceName), and backticked inline
 *     code/command tokens ("`ssh office-lab-mbp-1`").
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

import { listAgents } from "../imessage/imessage.service";
import { detectExactNamedDevices, detectNamedDevices, selectComputerDriver } from "./driver";

const mockListAgents = listAgents as jest.Mock;

const row = (over: Record<string, unknown> = {}) => ({
  id: "agent-1",
  userId: "user-1",
  label: "office-lab-mbp-1",
  deviceId: "device-1",
  deviceName: "mbp-1.local",
  isDefault: false,
  agentVersion: "0.9.45",
  lastSeenAt: new Date(),
  ...over,
});

beforeEach(() => {
  jest.clearAllMocks();
});

describe("f5e44851 Part 1 — COMMON_NOUNS guard in detectExactNamedDevices", () => {
  const genericFleet = () => [
    row({ id: "a-mac", label: "Mac", deviceName: "mac-host.local", deviceId: "dev-mac", isDefault: true }),
    row({ id: "a-pri", label: "Primary", deviceName: "primary-host.local", deviceId: "dev-pri" }),
    row({ id: "a-lap", label: "Laptop", deviceName: "laptop-host.local", deviceId: "dev-lap" }),
    row({ id: "a-mbp3", label: "office-lab-mbp-3", deviceName: "mbp-3.local", deviceId: "dev-mbp3" }),
  ];

  it("ordinary prose mentioning 'Mac', 'Primary', 'Laptop', 'Desktop', 'Computer', 'PC', 'Machine', 'Device' never triggers detectExactNamedDevices or DEVICE MISMATCH", async () => {
    const fleet = genericFleet();
    mockListAgents.mockResolvedValue(fleet);
    const prose = "Take a screenshot on the Mac primary display and inspect the laptop window on this computer.";
    expect(detectExactNamedDevices(prose, fleet)).toEqual([]);
    expect(detectNamedDevices(prose, fleet)).toEqual([]);

    const sel = await selectComputerDriver("user-1", "office-lab-mbp-3", prose);
    expect(sel.agentId).toBe("a-mbp3");
    expect(sel.taskTextNamesOtherThanParam).toBeUndefined();
  });
});

describe("f5e44851 Part 1 — separator-variant whitespaceNeighbors, span masking, and duplicate rows", () => {
  it("separator-variant 'office lab mbp 3' does not match sibling 'mbp-3'", async () => {
    const fleet = [
      row({ id: "a-mbp3-full", label: "office-lab-mbp-3", deviceName: "office-lab-mbp-3.local", deviceId: "dev-3", isDefault: true }),
      row({ id: "a-mbp3-short", label: "mbp-3", deviceName: "short-mbp3.local", deviceId: "dev-3-other" }),
    ];
    mockListAgents.mockResolvedValue(fleet);

    expect(detectExactNamedDevices("Check office lab mbp 3 right now", fleet).map((d) => d.id)).toEqual(["a-mbp3-full"]);
    const sel = await selectComputerDriver("user-1", "office-lab-mbp-3", "Check office lab mbp 3 right now");
    expect(sel.agentId).toBe("a-mbp3-full");
    expect(sel.taskTextNamesOtherThanParam).toBeUndefined();
  });

  it("re-paired / stale duplicate rows sharing match.deviceName or match.deviceId never trigger DEVICE MISMATCH or multi-device refusal", async () => {
    const fleet = [
      row({ id: "a-stale", label: "old-mbp-3", deviceName: "mbp-3.local", deviceId: "dev-mbp3", agentVersion: "0.2.0" }),
      row({ id: "a-active", label: "office-lab-mbp-3", deviceName: "mbp-3.local", deviceId: "dev-mbp3", isDefault: true }),
    ];
    mockListAgents.mockResolvedValue(fleet);

    const selExplicit = await selectComputerDriver("user-1", "office-lab-mbp-3", "Check old-mbp-3 screen status");
    expect(selExplicit.agentId).toBe("a-active");
    expect(selExplicit.taskTextNamesOtherThanParam).toBeUndefined();

    const selAuto = await selectComputerDriver("user-1", undefined, "Check office-lab-mbp-3 (formerly old-mbp-3)");
    expect(selAuto.driver).not.toBeNull();
    expect(selAuto.agentId).toBe("a-active");
  });

  it("two distinct physical machines with DIFFERENT non-empty deviceIds sharing a default hostname like 'MacBook Pro' are NEVER collapsed", async () => {
    const fleet = [
      row({ id: "a-alice", label: "alice-laptop", deviceName: "MacBook Pro", deviceId: "dev-alice-001", isDefault: true }),
      row({ id: "a-bob", label: "bob-laptop", deviceName: "MacBook Pro", deviceId: "dev-bob-002" }),
    ];
    mockListAgents.mockResolvedValue(fleet);

    // Naming BOTH in task text without an explicit device param must still refuse as multi-device
    const selMulti = await selectComputerDriver("user-1", undefined, "Compare alice-laptop and bob-laptop");
    expect(selMulti.driver).toBeNull();
    expect(selMulti.taskTextNamedDevices).toEqual(["alice-laptop", "bob-laptop"]);

    // Explicitly driving alice-laptop while task prose names ONLY bob-laptop must still report DEVICE MISMATCH
    const selMismatch = await selectComputerDriver("user-1", "alice-laptop", "Open Terminal on bob-laptop");
    expect(selMismatch.agentId).toBe("a-alice");
    expect(selMismatch.taskTextNamesOtherThanParam).toEqual(["bob-laptop"]);
  });

  it("re-paired row missing deviceId still deduplicates on a specific non-generic deviceName, but NOT on generic COMMON_NOUNS like 'Mac'", async () => {
    const specificFleet = [
      row({ id: "a-legacy", label: "old-studio", deviceName: "studio-rack-7.local", deviceId: null, agentVersion: "0.2.0" }),
      row({ id: "a-new", label: "studio-rack-7", deviceName: "studio-rack-7.local", deviceId: "dev-studio-7", isDefault: true }),
    ];
    mockListAgents.mockResolvedValue(specificFleet);
    const deduped = await selectComputerDriver("user-1", "studio-rack-7", "Check old-studio display");
    expect(deduped.taskTextNamesOtherThanParam).toBeUndefined();

    const genericNameFleet = [
      row({ id: "a-m1", label: "alpha-host", deviceName: "Mac", deviceId: null, isDefault: true }),
      row({ id: "a-m2", label: "beta-host", deviceName: "Mac", deviceId: "dev-beta" }),
    ];
    mockListAgents.mockResolvedValue(genericNameFleet);
    const distinctGeneric = await selectComputerDriver("user-1", "alpha-host", "Check beta-host status");
    expect(distinctGeneric.taskTextNamesOtherThanParam).toEqual(["beta-host"]);
  });

  it("naming the driven machine alongside a secondary host ('on office-lab-mbp-3, SSH to office-lab-mbp-1') emits NO false DEVICE MISMATCH, while naming ONLY another host STILL fires", async () => {
    const fleet = [
      row({ id: "a-mbp1", label: "office-lab-mbp-1", deviceName: "mbp-1.local", deviceId: "dev-1" }),
      row({ id: "a-mbp3", label: "office-lab-mbp-3", deviceName: "mbp-3.local", deviceId: "dev-3", isDefault: true }),
    ];
    mockListAgents.mockResolvedValue(fleet);

    const clean = await selectComputerDriver("user-1", "office-lab-mbp-3", "On office-lab-mbp-3, open Terminal and SSH to office-lab-mbp-1.");
    expect(clean.agentId).toBe("a-mbp3");
    expect(clean.taskTextNamesOtherThanParam).toBeUndefined();

    // Detector recall: naming ONLY the other host still flags DEVICE MISMATCH.
    const mismatch = await selectComputerDriver("user-1", "office-lab-mbp-3", "Open Terminal on office-lab-mbp-1 and check disk space.");
    expect(mismatch.agentId).toBe("a-mbp3");
    expect(mismatch.taskTextNamesOtherThanParam).toEqual(["office-lab-mbp-1"]);
  });
});

describe("f5e44851 Part 1 — maskAddresses hardening (trailing-slash paths, 1-dot .local hostnames, backticks)", () => {
  const fleet = () => [
    row({ id: "a-home", label: "home-owner-mbp", deviceName: "home-owner-mbp.local", deviceId: "dev-home" }),
    row({ id: "a-mbp1", label: "office-lab-mbp-1", deviceName: "mbp-1.local", deviceId: "dev-1" }),
    row({ id: "a-foo", label: "foo", deviceName: "delta-box.local", deviceId: "dev-foo" }),
    row({ id: "a-mbp3", label: "office-lab-mbp-3", deviceName: "mbp-3.local", deviceId: "dev-3", isDefault: true }),
  ];

  it("masks trailing-slash directory paths like 'home-owner-mbp/'", async () => {
    mockListAgents.mockResolvedValue(fleet());
    const task = "Open Finder and list the home-owner-mbp/ directory.";
    expect(detectExactNamedDevices(task, fleet())).toEqual([]);
    const sel = await selectComputerDriver("user-1", "office-lab-mbp-3", task);
    expect(sel.taskTextNamesOtherThanParam).toBeUndefined();
  });

  it("masks 1-dot local hostnames like 'foo.local' when not a paired deviceName, while still matching a paired deviceName like 'mbp-1.local'", () => {
    expect(detectExactNamedDevices("Ping foo.local from Terminal", fleet())).toEqual([]);
    expect(detectNamedDevices("Ping foo.local from Terminal", fleet())).toEqual([]);
    // Paired deviceName still matches directly
    expect(detectExactNamedDevices("Look at mbp-1.local right now", fleet()).map((d) => d.id)).toEqual(["a-mbp1"]);
  });

  it("masks backticked inline code and fenced command blocks", async () => {
    mockListAgents.mockResolvedValue(fleet());
    const inlineTask = "Run `ssh office-lab-mbp-1 uptime` and report the output.";
    expect(detectExactNamedDevices(inlineTask, fleet())).toEqual([]);
    expect(detectNamedDevices(inlineTask, fleet())).toEqual([]);
    const sel = await selectComputerDriver("user-1", "office-lab-mbp-3", inlineTask);
    expect(sel.taskTextNamesOtherThanParam).toBeUndefined();

    const fencedTask = "Paste this into Terminal:\n```bash\nrsync -a home-owner-mbp/ /tmp/\n```";
    expect(detectExactNamedDevices(fencedTask, fleet())).toEqual([]);
  });
});

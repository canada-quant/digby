/**
 * Ticket 62dbe371 facet 1 — a chat's computer-use device lock must not survive
 * the run that held it (three stop_run calls left all five paired Macs locked).
 *
 * The acquire path now indexes the held lock token under its chat
 * (rememberComputerUseLockForChat); the run-finalize path calls
 * releaseComputerUseLocksForChat(chatId), which compare-and-deletes the real
 * lock + holder keys even when the holding session's own finally never ran.
 */
const store = new Map<string, string>();
const redisMock = {
  set: jest.fn(async (key: string, value: string, opts?: { NX?: boolean; PX?: number }) => {
    if (opts?.NX && store.has(key)) return null;
    store.set(key, value);
    return "OK";
  }),
  get: jest.fn(async (key: string) => store.get(key) ?? null),
  del: jest.fn(async (key: string) => (store.delete(key) ? 1 : 0)),
  eval: jest.fn(async (_script: string, args: { keys: string[]; arguments: string[] }) => {
    const [key] = args.keys;
    const [token] = args.arguments;
    if (store.get(key) === token) { store.delete(key); return 1; }
    return 0;
  }),
};
jest.mock("../../../config/redis", () => ({ __esModule: true, default: redisMock }));
jest.mock("../../../utils/logger", () => ({
  __esModule: true,
  default: { info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() },
}));

import {
  acquireComputerUseLock,
  recordComputerUseHolder,
  describeComputerUseHolder,
  rememberComputerUseLockForChat,
  releaseComputerUseLocksForChat,
  computerUseLockHeld,
} from "./use-lock";

beforeEach(() => {
  store.clear();
  jest.clearAllMocks();
});

describe("62dbe371 — chat-indexed device lock release on run finalize", () => {
  it("releases the held device lock AND its holder record for the chat", async () => {
    const token = await acquireComputerUseLock("u1", 20 * 60_000, "mac-1");
    expect(token).toBeTruthy();
    await recordComputerUseHolder("u1", "mac-1", { chatId: "chat-42", lane: "coding session chat-42" }, 20 * 60_000);
    await rememberComputerUseLockForChat("chat-42", "u1", "mac-1", token!, 20 * 60_000);
    expect(await computerUseLockHeld("u1", "mac-1")).toBe(true);
    expect((await describeComputerUseHolder("u1", "mac-1"))?.chatId).toBe("chat-42");

    const released = await releaseComputerUseLocksForChat("chat-42");

    expect(released).toBe(1);
    expect(await computerUseLockHeld("u1", "mac-1")).toBe(false);
    expect(await describeComputerUseHolder("u1", "mac-1")).toBeNull();
  });

  it("never deletes a successor's lock (token mismatch) and drops the stale index", async () => {
    const token = await acquireComputerUseLock("u1", 60_000, "mac-1");
    await rememberComputerUseLockForChat("chat-42", "u1", "mac-1", token!, 60_000);
    // A successor re-took the key after this chat's token lapsed.
    store.set("computer-use:lock:u1:mac-1", "other-token");
    store.set("computer-use:lock:u1", "other-token");

    const released = await releaseComputerUseLocksForChat("chat-42");

    expect(released).toBe(0);
    expect(await computerUseLockHeld("u1", "mac-1")).toBe(true);
    expect(store.has("computer-use:lock:chat:chat-42")).toBe(false);
  });

  it("is a no-op for a chat with no recorded lock", async () => {
    await expect(releaseComputerUseLocksForChat("chat-none")).resolves.toBe(0);
  });
});

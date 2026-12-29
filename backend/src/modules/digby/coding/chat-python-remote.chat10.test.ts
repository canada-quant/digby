/**
 * CHAT-10 port (2026-11-20) — the chat code interpreter's route to Docker in
 * production (chat-python-remote.ts): the web boxes have no Docker, box C's
 * worker answers over Redis. Driven against an in-memory pub/sub bus. Pins:
 *   - a round trip: request → claim → ack → result, text + image IDS only;
 *   - two responders (a deploy's old + new worker) never BOTH run a program;
 *   - nobody listening → `unavailable` at once (the code was NOT run);
 *   - no ack inside the ack window → `unavailable`; an ack with no result
 *     inside the budget → `lost` (may have run — never retried);
 *   - the per-host in-flight cap answers with the capacity sentence;
 *   - `remove` reaches the host; malformed / forged requests are ignored;
 *   - the host advertises itself (heartbeat key) only once started, and the
 *     web side's offer check reads exactly that key.
 */
jest.mock('../../../utils/logger', () => ({ __esModule: true, default: { info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() } }));

import {
  createPyexecRequester, startPyexecResponder, parsePyexecRequest, remotePythonHostAvailable,
  PYEXEC_REQUEST_CHANNEL, PYEXEC_REPLY_PREFIX, PYEXEC_HEARTBEAT_KEY, PYEXEC_MAX_INFLIGHT,
  type RemoteRunResult,
} from './chat-python-remote';

/** A tiny in-memory Redis: pub/sub (channels + patterns) and SET NX / GET. */
class Bus {
  subs = new Map<string, Set<(m: string, c: string) => void>>();
  psubs = new Map<string, Set<(m: string, c: string) => void>>();
  kv = new Map<string, string>();
  client(): any {
    // eslint-disable-next-line @typescript-eslint/no-this-alias -- the fake client's methods close over the bus
    const bus = this;
    const mine: Array<() => void> = [];
    return {
      duplicate: () => bus.client(),
      connect: async () => undefined,
      quit: async () => { for (const off of mine.splice(0)) off(); },
      on: () => undefined,
      async publish(channel: string, message: string) {
        let n = 0;
        for (const fn of bus.subs.get(channel) ?? []) { n++; setImmediate(() => fn(message, channel)); }
        for (const [pat, set] of bus.psubs) {
          if (pat.endsWith('*') && channel.startsWith(pat.slice(0, -1))) for (const fn of set) { n++; setImmediate(() => fn(message, channel)); }
        }
        return n;
      },
      async subscribe(channel: string, fn: (m: string, c: string) => void) {
        const set = bus.subs.get(channel) ?? new Set();
        set.add(fn); bus.subs.set(channel, set);
        mine.push(() => set.delete(fn));
      },
      async unsubscribe(channel: string) { bus.subs.get(channel)?.clear(); },
      async pSubscribe(pattern: string, fn: (m: string, c: string) => void) {
        const set = bus.psubs.get(pattern) ?? new Set();
        set.add(fn); bus.psubs.set(pattern, set);
        mine.push(() => set.delete(fn));
      },
      async pUnsubscribe() { /* quit removes */ },
      async set(k: string, v: string, o?: { NX?: boolean }) {
        if (o?.NX && bus.kv.has(k)) return null;
        bus.kv.set(k, v);
        return 'OK';
      },
      async get(k: string) { return bus.kv.get(k) ?? null; },
    };
  }
}

const ARGS = { code: 'print(1)', files: [], timeoutSec: 60 };
const USER = 'user-0000001';
const CHAT = 'c0ffee00-0000-4000-8000-000000000001';

describe('chat-python-remote — request / reply', () => {
  it('round trip: one host claims, acks and answers with text + image ids', async () => {
    const bus = new Bus();
    const runs: any[] = [];
    const host = await startPyexecResponder({
      client: bus.client(), capacityText: 'CAP', heartbeatRefreshMs: 60_000,
      run: async (req) => { runs.push(req); return { text: 'Python finished — exit code 0', ghost: true, images: [{ mediaType: 'image/png', name: 'c.png', fileId: 'gf-1' }] } as RemoteRunResult; },
      remove: async () => true,
    });
    const web = createPyexecRequester(bus.client());
    const out = await web.run(USER, CHAT, ARGS, 5_000);
    expect(out).toEqual({ kind: 'done', result: { text: 'Python finished — exit code 0', ghost: true, images: [{ mediaType: 'image/png', name: 'c.png', fileId: 'gf-1' }] } });
    expect(runs).toHaveLength(1);
    expect(runs[0]).toMatchObject({ op: 'run', userId: USER, chatId: CHAT, args: ARGS });
    await web.close(); await host.stop();
  });

  it('round trip (eefc1c60): the originating run\'s remedy flag rides the request and reaches the HOST as a parsed boolean', async () => {
    const bus = new Bus();
    const runs: any[] = [];
    const host = await startPyexecResponder({
      client: bus.client(), capacityText: 'CAP', heartbeatRefreshMs: 60_000,
      run: async (req) => { runs.push(req); return { text: 'Python finished — exit code 0', ghost: false, images: [] } as RemoteRunResult; },
      remove: async () => true,
    });
    const web = createPyexecRequester(bus.client());
    // A narrowed chat run (no platform slice): the flag must survive publish →
    // parse → host so the HOST's store-time quota refusal matches the caller.
    const out = await web.run(USER, CHAT, ARGS, 5_000, { deleteDocumentExecutable: false });
    expect(out.kind).toBe('done');
    expect(runs).toHaveLength(1);
    expect(runs[0]).toMatchObject({ op: 'run', userId: USER, chatId: CHAT, args: ARGS, deleteDocumentExecutable: false });
    // The legacy shape (no flag) never forges one: the host sees the unset contract.
    const out2 = await web.run(USER, CHAT, ARGS, 5_000);
    expect(out2.kind).toBe('done');
    expect(runs[1]).toMatchObject({ op: 'run', userId: USER, chatId: CHAT, args: ARGS });
    expect(runs[1].deleteDocumentExecutable).toBeUndefined();
    await web.close(); await host.stop();
  });

  it('two listening hosts (a deploy\'s old + new worker) never both run the program', async () => {
    const bus = new Bus();
    let runs = 0;
    const mk = () => startPyexecResponder({ client: bus.client(), capacityText: 'CAP', heartbeatRefreshMs: 60_000, run: async () => { runs++; return { text: 'ok', ghost: false, images: [] }; }, remove: async () => true });
    const [a, b] = await Promise.all([mk(), mk()]);
    const web = createPyexecRequester(bus.client());
    expect((await web.run(USER, CHAT, ARGS, 5_000)).kind).toBe('done');
    await new Promise((r) => setTimeout(r, 20));
    expect(runs).toBe(1);
    await web.close(); await a.stop(); await b.stop();
  });

  it('nobody listening → unavailable at once (the code was NOT run)', async () => {
    const bus = new Bus();
    const web = createPyexecRequester(bus.client(), { ackTimeoutMs: 60_000 });
    const t0 = Date.now();
    expect(await web.run(USER, CHAT, ARGS, 60_000)).toEqual({ kind: 'unavailable' });
    expect(Date.now() - t0).toBeLessThan(2_000);
    await web.close();
  });

  it('a listener that never acks → unavailable after the ack window', async () => {
    const bus = new Bus();
    const silent = bus.client();
    await silent.subscribe(PYEXEC_REQUEST_CHANNEL, () => undefined); // e.g. a host already claimed by a twin
    const web = createPyexecRequester(bus.client(), { ackTimeoutMs: 50 });
    expect(await web.run(USER, CHAT, ARGS, 5_000)).toEqual({ kind: 'unavailable' });
    await web.close();
  });

  it('acked but no result inside the budget → lost (it may have run; the caller never retries)', async () => {
    const bus = new Bus();
    const host = await startPyexecResponder({ client: bus.client(), capacityText: 'CAP', heartbeatRefreshMs: 60_000, run: () => new Promise(() => undefined), remove: async () => true });
    const web = createPyexecRequester(bus.client(), { ackTimeoutMs: 1_000 });
    expect(await web.run(USER, CHAT, ARGS, 1_200)).toEqual({ kind: 'lost' });
    await web.close(); await host.stop();
  });

  it(`answers with the capacity sentence past ${PYEXEC_MAX_INFLIGHT} runs in flight`, async () => {
    const bus = new Bus();
    let release!: () => void;
    const gate = new Promise<void>((r) => { release = r; });
    const host = await startPyexecResponder({ client: bus.client(), capacityText: 'AT CAPACITY', heartbeatRefreshMs: 60_000, run: async () => { await gate; return { text: 'ok', ghost: false, images: [] }; }, remove: async () => true });
    const web = createPyexecRequester(bus.client());
    const busy = Array.from({ length: PYEXEC_MAX_INFLIGHT }, () => web.run(USER, CHAT, ARGS, 5_000));
    await new Promise((r) => setTimeout(r, 20));
    const over = await web.run(USER, CHAT, ARGS, 5_000);
    expect(over).toEqual({ kind: 'done', result: { text: 'AT CAPACITY', ghost: false, images: [] } });
    release();
    expect((await Promise.all(busy)).every((o) => o.kind === 'done')).toBe(true);
    await web.close(); await host.stop();
  });

  it('remove reaches the host and reports what it did', async () => {
    const bus = new Bus();
    const removed: string[] = [];
    const host = await startPyexecResponder({ client: bus.client(), capacityText: 'CAP', heartbeatRefreshMs: 60_000, run: async () => ({ text: '', ghost: false, images: [] }), remove: async (c) => { removed.push(c); return true; } });
    const web = createPyexecRequester(bus.client());
    expect(await web.remove(CHAT)).toBe(true);
    expect(removed).toEqual([CHAT]);
    await web.close(); await host.stop();
    expect(await createPyexecRequester(new Bus().client()).remove(CHAT)).toBeNull(); // nobody listening
  });
});

describe('chat-python-remote — wire hygiene + advertising', () => {
  const ok = (over: Record<string, unknown> = {}) => JSON.stringify({ id: 'abcdef12-0000', replyTo: `${PYEXEC_REPLY_PREFIX}abcdef12-0000`, op: 'run', userId: USER, chatId: CHAT, args: ARGS, ...over });

  it('accepts a well-formed request and ignores forged / malformed ones', () => {
    expect(parsePyexecRequest(ok())).toMatchObject({ op: 'run', userId: USER, chatId: CHAT });
    expect(parsePyexecRequest(ok({ replyTo: 'some:other:channel' }))).toBeNull(); // replies only to its own id
    expect(parsePyexecRequest(ok({ op: 'exec' }))).toBeNull();
    expect(parsePyexecRequest(ok({ userId: '../x' }))).toBeNull();
    expect(parsePyexecRequest(ok({ chatId: '' }))).toBeNull();
    expect(parsePyexecRequest(ok({ args: { code: 1, files: [], timeoutSec: 1 } }))).toBeNull();
    expect(parsePyexecRequest(ok({ args: { code: 'x', files: Array(21).fill('f'), timeoutSec: 1 } }))).toBeNull();
    expect(parsePyexecRequest('x'.repeat(300 * 1024))).toBeNull();
    expect(parsePyexecRequest('not json')).toBeNull();
    expect(parsePyexecRequest(JSON.stringify({ id: 'abcdef12-0000', replyTo: `${PYEXEC_REPLY_PREFIX}abcdef12-0000`, op: 'remove', chatId: CHAT }))).toEqual({ id: 'abcdef12-0000', replyTo: `${PYEXEC_REPLY_PREFIX}abcdef12-0000`, op: 'remove', chatId: CHAT });
  });

  it('(eefc1c60) accepts the remedy flag as an OPTIONAL boolean — anything else degrades to the unset contract, never a forged flag', () => {
    expect(parsePyexecRequest(ok({ deleteDocumentExecutable: false }))).toMatchObject({ op: 'run', userId: USER, chatId: CHAT, deleteDocumentExecutable: false });
    expect(parsePyexecRequest(ok({ deleteDocumentExecutable: true }))).toMatchObject({ op: 'run', userId: USER, chatId: CHAT, deleteDocumentExecutable: true });
    // Narrow the | null / 'remove' union the parser returns so the flag reads
    // type-check (a non-run parse here is itself a failure of the test).
    const runReq = (raw: string) => {
      const r = parsePyexecRequest(raw);
      if (!r || r.op !== 'run') throw new Error('expected a parsed run request');
      return r;
    };
    expect(runReq(ok()).deleteDocumentExecutable).toBeUndefined();
    expect(runReq(ok({ deleteDocumentExecutable: 'yes' })).deleteDocumentExecutable).toBeUndefined();
    expect(runReq(ok({ deleteDocumentExecutable: 1 })).deleteDocumentExecutable).toBeUndefined();
  });

  it('a started host sets the heartbeat key the web boxes\' offer check reads', async () => {
    const bus = new Bus();
    const getter = async (k: string) => bus.kv.get(k) ?? null;
    expect(await remotePythonHostAvailable(Date.now(), getter)).toBe(false);
    const host = await startPyexecResponder({ client: bus.client(), capacityText: 'CAP', heartbeatRefreshMs: 60_000, run: async () => ({ text: '', ghost: false, images: [] }), remove: async () => true });
    expect(bus.kv.get(PYEXEC_HEARTBEAT_KEY)).toBeTruthy();
    expect(await remotePythonHostAvailable(Date.now(), getter)).toBe(true);
    await host.stop();
    // A Redis error reads as "no host" — the tool is then simply not offered.
    expect(await remotePythonHostAvailable(Date.now(), async () => { throw new Error('redis down'); })).toBe(false);
  });
});

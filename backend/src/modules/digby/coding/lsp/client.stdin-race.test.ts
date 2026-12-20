/**
 * LspClient: a crash's EPIPE-before-exit race.
 *
 * A crashing language server breaks the pipe a beat before Node delivers the
 * process 'exit' event. Which event the client saw first decided the error
 * pending requests got: "stdin closed (EPIPE)" (exit code and stderr lost) or
 * "exited with code N". The real-process test in client.test.ts flaked on a
 * loaded CI runner because of it. These tests drive both orders with a fake
 * process, so the outcome is deterministic.
 */
import { EventEmitter } from 'events';
import { LspClient, LspError, STDIN_EXIT_GRACE_MS, type LspProcessLike } from './client';

function fakeProcess() {
  const proc = new EventEmitter() as EventEmitter & LspProcessLike;
  const stdin = new EventEmitter() as EventEmitter & NonNullable<LspProcessLike['stdin']>;
  stdin.write = (_chunk: Buffer, cb?: (err?: Error | null) => void) => { cb?.(null); return true; };
  stdin.end = () => {};
  const stdout = new EventEmitter();
  const stderr = new EventEmitter();
  Object.assign(proc, { stdin, stdout, stderr, kill: () => true });
  return { proc, stdin, stderr };
}

const epipe = () => Object.assign(new Error('write EPIPE'), { code: 'EPIPE' });

describe('LspClient: stdin error vs exit ordering', () => {
  it('EPIPE first, exit shortly after: pending requests get the exit code and stderr, not the pipe error', async () => {
    const { proc, stdin, stderr } = fakeProcess();
    const client = new LspClient(proc, { name: 'fake' });
    const pending = client.request('textDocument/definition', {}, 10_000).catch((e) => e);
    stderr.emit('data', Buffer.from('boom on definition\n'));
    stdin.emit('error', epipe());
    await new Promise((r) => setTimeout(r, 20));
    expect(client.closed).toBe(false); // still inside the grace window
    proc.emit('exit', 3, null);
    const err: any = await pending;
    expect(err).toBeInstanceOf(LspError);
    expect(err.kind).toBe('exited');
    expect(err.message).toMatch(/fake language server exited with code 3/);
    expect(err.message).toContain('boom on definition');
    expect(client.exit).toEqual({ code: 3, signal: null });
  });

  it('a write error reported through the write callback waits for exit the same way', async () => {
    const { proc, stdin } = fakeProcess();
    stdin.write = (_chunk: Buffer, cb?: (err?: Error | null) => void) => { setImmediate(() => cb?.(epipe())); return false; };
    const client = new LspClient(proc, { name: 'fake' });
    const pending = client.request('textDocument/hover', {}, 10_000).catch((e) => e);
    await new Promise((r) => setTimeout(r, 10));
    proc.emit('exit', 1, null);
    const err: any = await pending;
    expect(err.message).toMatch(/exited with code 1/);
  });

  it('EPIPE with no exit: the pipe error stands once the grace passes', async () => {
    jest.useFakeTimers();
    try {
      const { proc, stdin } = fakeProcess();
      const client = new LspClient(proc, { name: 'fake' });
      const pending = client.request('textDocument/definition', {}, 60_000).catch((e) => e);
      stdin.emit('error', epipe());
      jest.advanceTimersByTime(STDIN_EXIT_GRACE_MS - 1);
      expect(client.closed).toBe(false);
      jest.advanceTimersByTime(1);
      expect(client.closed).toBe(true);
      const err: any = await pending;
      expect(err.kind).toBe('exited');
      expect(err.message).toMatch(/fake language server stdin closed \(EPIPE\)/);
      // later requests fail fast with the same reason
      await expect(client.request('shutdown', null)).rejects.toMatchObject({ kind: 'exited' });
    } finally {
      jest.useRealTimers();
    }
  });

  it('exit first (the usual order) still fails at once with the exit code', async () => {
    const { proc } = fakeProcess();
    const client = new LspClient(proc, { name: 'fake' });
    const pending = client.request('initialize', {}, 10_000).catch((e) => e);
    proc.emit('exit', null, 'SIGKILL');
    const err: any = await pending;
    expect(client.closed).toBe(true);
    expect(err.message).toMatch(/exited on SIGKILL/);
  });
});

/**
 * execInContainer's exit marker for a `docker exec` the harness killed at its
 * timeout. Node reports such a kill with `killed: true` and no exit code; the
 * marker used to be the non-numeric "[exit: error — timed out]", which
 * run_command's numeric parse missed, so a timed-out command read as OK. It is
 * now stamped with the numeric 124 (see exit-marker.ts).
 */

jest.mock('../../../utils/logger', () => ({
  __esModule: true,
  default: { info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn(), log: jest.fn() },
}));
jest.mock('../../../config/database', () => ({
  __esModule: true,
  default: { chatCodingState: { findMany: jest.fn(), findUnique: jest.fn(async () => ({ projectId: null })) }, agentRun: { count: jest.fn() } },
}));
jest.mock('fs/promises', () => ({
  __esModule: true,
  ...jest.requireActual('fs/promises'),
  access: jest.fn(async () => undefined),
  statfs: jest.fn(async () => ({ blocks: 100, bavail: 50 })), // healthy disk: the pre-exec guard stays quiet
}));
const execFileMock = jest.fn();
jest.mock('child_process', () => ({ execFile: (...args: any[]) => execFileMock(...args) }));

import { execInContainer, __resetPreExecDiskGuardForTest } from './container.service';

const SESSION = 'sess-exit-timeout-01';
const TAIL = (s: string) => s.trimEnd().split('\n').pop();

/** `docker exec` of the command fails with `err`; every other docker call succeeds. */
function failCommandExecWith(err: Record<string, unknown>) {
  execFileMock.mockImplementation((_cmd: string, args: string[], _o: unknown, cb: any) => {
    if (args[0] !== 'exec') return cb(null, { stdout: '', stderr: '' });
    const e = Object.assign(new Error('Command failed'), err);
    return cb(e, { stdout: err.stdout ?? '', stderr: err.stderr ?? '' });
  });
}

beforeEach(() => {
  jest.clearAllMocks();
  __resetPreExecDiskGuardForTest();
});

describe('execInContainer — exit marker stamping', () => {
  it('a docker exec killed at the timeout is stamped [exit: 124 — timed out]', async () => {
    failCommandExecWith({ killed: true, code: null, signal: 'SIGTERM', stdout: 'partial out', stderr: 'partial err' });
    const r = await execInContainer(SESSION, 'sleep 999', '/wt', 50);
    expect(r.stdout).toBe('partial out');
    expect(r.stderr).toContain('partial err');
    expect(TAIL(r.stderr)).toBe('[exit: 124 — timed out]');
  });

  it('a real non-zero exit keeps its own code; a string error code is kept as-is', async () => {
    failCommandExecWith({ code: 2, stderr: 'boom' });
    expect(TAIL((await execInContainer(SESSION, 'false', '/wt', 5_000)).stderr)).toBe('[exit: 2]');
    failCommandExecWith({ code: 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER', stderr: '' });
    expect(TAIL((await execInContainer(SESSION, 'yes', '/wt', 5_000)).stderr)).toBe('[exit: ERR_CHILD_PROCESS_STDIO_MAXBUFFER]');
  });

  it('a clean exit 0 stamps nothing', async () => {
    execFileMock.mockImplementation((_cmd: string, _args: string[], _o: unknown, cb: any) => cb(null, { stdout: 'ok\n', stderr: '' }));
    const r = await execInContainer(SESSION, 'echo ok', '/wt', 5_000);
    expect(r.stdout).toBe('ok\n');
    expect(r.stderr).not.toContain('[exit:');
  });
});

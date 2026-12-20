/**
 * Ticket c715e8c2 — the framework defect behind "an unhealthy session container
 * blocked a lane", owner ruling oq_7d845011: fix the FRAMEWORK cause, not the
 * user's workspace.
 *
 * Failure mode (proven from production telemetry, not inferred):
 *   Docker can leave a container OBJECT in a state it will never start —
 *   `Error response from daemon: container is marked for removal and cannot be
 *   started`. `docker start` cannot recover that state; only removing the
 *   object can. The old code let the start error escape to the outer catch,
 *   which memoed the session as failed and left the ghost object IN PLACE, so
 *   every later run re-entered the SAME dead name. Live replay
 *   (app_error_logs, 48 h window):
 *     dev-container: ensure failed for 83e4fbf9 (falling back to per-session):
 *       Error response from daemon: container is marked for removal and cannot
 *       be started / failed to start containers: digby-dev-83e4fbf9-e18
 *   at 2026-11-09T19:58Z, 21:00Z and 23:26Z — the same wedge, hours apart, no
 *   recovery. The per-session path shared it verbatim
 *   (`docker start digby-code-a6c43bef-5a5` at 2026-11-09T20:59Z).
 *
 * The fix must SELF-HEAL: remove the dead object and re-provision, instead of
 * reporting "isolated execution is temporarily unavailable" for the rest of
 * the run. The worktree lives on the shared workspace volume, so nothing
 * durable is lost by dropping the container.
 *
 * Also pinned here: the DIAGNOSTIC defect. `ensure failed for <sid>
 * (${err.message})` logged execFile's `Command failed: docker run -d --name …
 * --label … -v …` — the whole command line — so the daemon's actual reason sat
 * past the log-ingestion cap and was lost. That is why the ticket's own run
 * failures (da8e0816, 2026-11-09T21:27Z/21:37Z) carry no usable reason today.
 */
process.env.CODING_CONTAINER_MODE = '1';

jest.mock('../../../utils/logger', () => ({
  __esModule: true,
  default: { info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() },
}));

jest.mock('../../../config/database', () => ({
  __esModule: true,
  default: {
    chatCodingState: { findMany: jest.fn(), findUnique: jest.fn() },
    agentRun: { count: jest.fn() },
  },
}));

const fsAccessMock = jest.fn();
jest.mock('fs/promises', () => ({
  __esModule: true,
  ...jest.requireActual('fs/promises'),
  access: (...args: any[]) => fsAccessMock(...args),
  statfs: jest.fn(async () => ({ blocks: 100, bavail: 50 })),
  rm: jest.fn(async () => undefined),
  mkdir: jest.fn(async () => undefined),
}));

const execFileMock = jest.fn();
jest.mock('child_process', () => ({ execFile: (...args: any[]) => execFileMock(...args) }));

import prisma from '../../../config/database';
import {
  ensureSessionContainer, isUnstartableContainerError, dockerFailureReason,
  __resetDockerAvailabilityForTest,
} from './container.service';

const logger = require('../../../utils/logger').default;
const mockedPrisma = prisma as unknown as {
  chatCodingState: { findUnique: jest.Mock };
};

/** Docker's real refusal when the container object is already being deleted. */
const MARKED_FOR_REMOVAL =
  'Error response from daemon: container is marked for removal and cannot be started';

beforeEach(() => {
  jest.clearAllMocks();
  __resetDockerAvailabilityForTest();
  fsAccessMock.mockResolvedValue(undefined);       // worktree exists → scoped create path
  mockedPrisma.chatCodingState.findUnique.mockResolvedValue({ projectId: null });
});

describe('isUnstartableContainerError (c715e8c2)', () => {
  test('matches the "marked for removal" refusal — the state docker start can never clear', () => {
    expect(isUnstartableContainerError(MARKED_FOR_REMOVAL)).toBe(true);
    expect(isUnstartableContainerError(`failed to start containers: digby-dev-83e4fbf9-e18\n${MARKED_FOR_REMOVAL}`)).toBe(true);
  });

  test('does NOT match a transient daemon problem (the container object is still ours)', () => {
    // A daemon blip must never be read as "this container is dead, delete it":
    // the object survives, and the next resolve starts it normally.
    expect(isUnstartableContainerError('Cannot connect to the Docker daemon at unix:///var/run/docker.sock')).toBe(false);
    expect(isUnstartableContainerError('Error response from daemon: No such container: digby-code-x')).toBe(false);
    expect(isUnstartableContainerError('')).toBe(false);
    expect(isUnstartableContainerError(undefined)).toBe(false);
  });
});

describe('dockerFailureReason (c715e8c2 diagnostic)', () => {
  test('surfaces the DAEMON reason first, not the command line', () => {
    const err = Object.assign(new Error(
      'Command failed: docker run -d --name digby-code-abc --label digby.code.session=abc --init --user 1001:1001 -e HOME=/tmp -v c',
    ), { stderr: `\n${MARKED_FOR_REMOVAL}\nfailed to start containers: digby-code-abc\n` });
    expect(dockerFailureReason(err)).toBe(MARKED_FOR_REMOVAL);
    expect(dockerFailureReason(err)).not.toContain('Command failed');
  });

  test('falls back to the message and stays bounded', () => {
    expect(dockerFailureReason(new Error('boom'))).toBe('boom');
    expect(dockerFailureReason(new Error('x'.repeat(900))).length).toBeLessThanOrEqual(240);
    expect(dockerFailureReason(undefined)).toBe('unknown');
  });
});

describe('ensureSessionContainer self-heals a permanently un-startable container (c715e8c2)', () => {
  test('a container Docker refuses to start is REMOVED and re-created — not left wedging the session', async () => {
    const sessionId = 'sess-unstartable-0001';
    const name = `digby-code-${sessionId.slice(0, 12)}`;
    const removals: string[] = [];
    const runs: string[][] = [];

    execFileMock.mockImplementation((_cmd: string, args: string[], _opts: any, cb: any) => {
      if (args[0] === 'info') return cb(null, { stdout: 'ok', stderr: '' });
      // The ghost object is still listed by `ps -a` — that is exactly what made
      // the old code re-enter it forever.
      if (args[0] === 'ps' && args.includes('-a')) return cb(null, { stdout: `${name}\n`, stderr: '' });
      if (args[0] === 'ps') return cb(null, { stdout: '', stderr: '' });
      if (args[0] === 'start') {
        return cb(
          Object.assign(new Error(`Command failed: docker start ${name}`), { code: 1, stdout: '', stderr: MARKED_FOR_REMOVAL }),
          '',
          '',
        );
      }
      if (args[0] === 'rm') { removals.push(args[args.length - 1]); return cb(null, { stdout: '', stderr: '' }); }
      if (args[0] === 'run') { runs.push(args); return cb(null, { stdout: '', stderr: '' }); }
      if (args[0] === 'exec') return cb(null, { stdout: 'HEAD', stderr: '' });
      return cb(null, { stdout: '', stderr: '' });
    });

    const ok = await ensureSessionContainer(sessionId);

    // RED before the fix: the start error escaped, the ghost stayed, ok=false.
    expect(ok).toBe(true);
    // The dead object was removed …
    expect(removals).toContain(name);
    // … and a FRESH container was provisioned under the same name.
    expect(runs).toHaveLength(1);
    expect(runs[0]).toContain(name);
  });

  test('a transient start failure is NOT treated as a dead container (no destructive rm)', async () => {
    const sessionId = 'sess-transient-0001';
    const name = `digby-code-${sessionId.slice(0, 12)}`;
    const removals: string[] = [];

    execFileMock.mockImplementation((_cmd: string, args: string[], _opts: any, cb: any) => {
      if (args[0] === 'info') return cb(null, { stdout: 'ok', stderr: '' });
      if (args[0] === 'ps' && args.includes('-a')) return cb(null, { stdout: `${name}\n`, stderr: '' });
      if (args[0] === 'ps') return cb(null, { stdout: '', stderr: '' });
      if (args[0] === 'start') {
        return cb(Object.assign(new Error('Command failed: docker start'), {
          code: 1, stdout: '', stderr: 'Cannot connect to the Docker daemon at unix:///var/run/docker.sock',
        }), '', '');
      }
      if (args[0] === 'rm') { removals.push(args[args.length - 1]); return cb(null, { stdout: '', stderr: '' }); }
      return cb(null, { stdout: '', stderr: '' });
    });

    const ok = await ensureSessionContainer(sessionId);

    expect(ok).toBe(false);
    expect(removals).toHaveLength(0); // never destroy a container over a daemon blip
  });

  test('the failure log names the daemon reason (not just the command line)', async () => {
    const sessionId = 'sess-diag-0001';
    const name = `digby-code-${sessionId.slice(0, 12)}`;
    const reason = 'Error response from daemon: invalid reference format in bind mount';

    execFileMock.mockImplementation((_cmd: string, args: string[], _opts: any, cb: any) => {
      if (args[0] === 'info') return cb(null, { stdout: 'ok', stderr: '' });
      if (args[0] === 'ps') return cb(null, { stdout: '', stderr: '' });
      if (args[0] === 'run') {
        // execFile's own message leads with the full command line; the daemon's
        // reason is on stderr. The old log used `.message` and lost the reason.
        return cb(Object.assign(
          new Error(`Command failed: docker run -d --name ${name} --label digby.code.session=${sessionId} --init --user 1001:1001`),
          { code: 1, stdout: '', stderr: reason },
        ), '', '');
      }
      return cb(null, { stdout: '', stderr: '' });
    });

    const ok = await ensureSessionContainer(sessionId);

    expect(ok).toBe(false);
    const logged = (logger.warn as jest.Mock).mock.calls.map((c: any[]) => String(c[0])).join('\n');
    expect(logged).toContain(reason);
  });
});
/**
 * REPLAY — ticket d9dc0145 (P2).
 *
 * THE REPORT. Schooltime lane 0037460b ran a scheduled BATCH firing
 * (run c91f45b6). Across a deploy wave the shared dev container was STOPPED
 * under it — not removed. Four consecutive `run_command` calls then failed in
 * 46 seconds (receipts 6527b861, 9867c0e2, 19b5bd0c, 577e62a6 at
 * 2026-11-09T07:44:50, :03, :15, :36Z), each surfaced only as `exitCode: 1`
 * with no "this did not run" notice, and the firing lost the rest of its night
 * close-out. The lane then had to re-derive its SSH path by hand.
 *
 * THE ROOT CAUSE. Docker has a THIRD "there is no usable container" dialect and
 * `isContainerGoneError` did not match it:
 *
 *     Error response from daemon: container 22718541aee… is not running
 *
 * That is not a wording nit. The predicate gates the entire recovery block in
 * `execInContainer`: the rebind, the `sharedVanished` flag that invalidates
 * dev-container.service's 20 s warm health memo, and the lane-facing addendum.
 * Missing it meant `ensureUserDevContainer` kept returning the SAME stopped
 * name from the warm memo on every subsequent call, re-failing identically —
 * the reported stale-handle loop — with the run never told why.
 *
 * THE SECOND HALF (honesty of the notice). A STOPPED container is revivable
 * with `docker start`, which keeps its writable layer — so `/tmp`, and with it
 * `$HOME/.ssh` (pw_dir=/tmp, ticket d9ed0c1f), SURVIVES. The pre-existing
 * addendum unconditionally said the SSH identity "died with the old container".
 * Appending that text to a stopped-container recovery would be false, and would
 * drive a lane to re-add a key that never left disk. A REMOVAL (`No such
 * container`) really does lose the layer, so that wording must stay for it.
 * Both profiles kill PROCESSES, which is why that sentence is shared.
 *
 * WHAT PROVES THIS RIGHT:
 *  (a) the matcher fires on the live string, INCLUDING the 64-hex id actually
 *      observed, and at exit 1 (the real receipts' code — not docker's 125);
 *  (b) it still refuses every pre-existing pinned-false case, above all the
 *      e2f40d10 `'Error response from daemon: is not running'` fixture, which
 *      has NO container id and must never trigger a recycle;
 *  (c) end-to-end through `execInContainer`, a stopped-container failure
 *      re-provisions and appends the SURVIVED-the-layer wording, while a
 *      removal appends the layer-LOST wording — the two must never swap.
 */

process.env.CODING_CONTAINER_MODE = '1';

jest.mock('../../../utils/logger', () => ({
  __esModule: true,
  default: { info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn(), log: jest.fn() },
}));
jest.mock('../../../config/database', () => ({
  __esModule: true,
  default: {
    chatCodingState: { findMany: jest.fn(), findUnique: jest.fn() },
    agentRun: { count: jest.fn() },
  },
}));

const fsAccessMock = jest.fn();
const fsStatfsMock = jest.fn();
const fsRmMock = jest.fn();
const fsMkdirMock = jest.fn();
jest.mock('fs/promises', () => ({
  __esModule: true,
  ...jest.requireActual('fs/promises'),
  access: (...args: any[]) => fsAccessMock(...args),
  statfs: (...args: any[]) => fsStatfsMock(...args),
  rm: (...args: any[]) => fsRmMock(...args),
  mkdir: (...args: any[]) => Promise.resolve(fsMkdirMock(...args)),
}));

const execFileMock = jest.fn();
jest.mock('child_process', () => ({ execFile: (...args: any[]) => execFileMock(...args) }));

const devEnsureMock = jest.fn();
jest.mock('./dev-container.service', () => ({
  __esModule: true,
  ensureUserDevContainer: (...a: any[]) => devEnsureMock(...a),
  ensureSessionEgressGrant: jest.fn(async () => null),
  invalidateDevContainerMemo: jest.fn(),
}));
jest.mock('./workspace-layout', () => ({
  ...jest.requireActual('./workspace-layout'),
  listSubtreeKeysSync: () => [],
}));

import prisma from '../../../config/database';
import {
  execInContainer, isContainerGoneError, isContainerStoppedError,
  __resetPreExecDiskGuardForTest, __resetDockerAvailabilityForTest,
  __resetSessionUserRowMemoForTest,
} from './container.service';

const mockedPrisma = prisma as unknown as {
  chatCodingState: { findMany: jest.Mock; findUnique: jest.Mock };
  agentRun: { count: jest.Mock };
};

const SESSION = 'sess-d9dc0145-stopped-01';
const CONTAINER = `digby-code-${SESSION.slice(0, 12)}`;
/** The id from the LIVE receipt rows (9fcc5ca8 / e4dc8df8 / 0ce2448d /
 *  caaeb7c5, 2026-11-09T07:44:50→07:45:36Z) — the incident's own container. */
const LIVE_ID = '22718541aee4c38048e3280dca7143c325a44c9ff88ea689d97b9c4bd3d3ab20';

/** The reporter's failure, verbatim from the fleet error rows. */
const stoppedStderr = (id = LIVE_ID) =>
  `Error response from daemon: container ${id} is not running\n\n[exit: 1]`;

const stoppedError = () => Object.assign(new Error('docker exec failed'), {
  code: 1,
  stdout: '',
  stderr: stoppedStderr(),
});

const goneError = () => Object.assign(new Error('docker exec failed'), {
  code: 1,
  stdout: '',
  stderr: `Error response from daemon: No such container: ${CONTAINER}`,
});

beforeEach(() => {
  jest.clearAllMocks();
  __resetPreExecDiskGuardForTest();
  __resetDockerAvailabilityForTest();
  __resetSessionUserRowMemoForTest();
  fsStatfsMock.mockResolvedValue({ blocks: 100, bavail: 50 }); // healthy disk
  fsAccessMock.mockResolvedValue(undefined);
  fsRmMock.mockResolvedValue(undefined);
  mockedPrisma.chatCodingState.findUnique.mockResolvedValue({ projectId: null });
  devEnsureMock.mockResolvedValue(null); // per-session path
});

// ── (1) the stopped-container dialect ───────────────────────────────────────
describe('isContainerGoneError — the "container is not running" dialect (d9dc0145)', () => {
  test('matches the LIVE incident string, id and all', () => {
    // The four failing receipts' own stderr. Before this ticket the predicate
    // returned false here, so no rebind happened and no notice was appended.
    expect(isContainerGoneError(stoppedStderr())).toBe(true);
    // exitCode 1 is what the receipts recorded — NOT docker's 125. The
    // exit-code guard only vetoes 0, so a real failure still fires.
    expect(isContainerGoneError(stoppedStderr(), 1)).toBe(true);
    expect(isContainerGoneError(stoppedStderr(), 125)).toBe(true);
  });

  test('fires without the trailing [exit: N] decoration and with the wrapper prefix', () => {
    expect(isContainerGoneError(`Error response from daemon: container ${LIVE_ID} is not running`)).toBe(true);
    expect(isContainerGoneError(`docker: Error response from daemon: container ${LIVE_ID} is not running`)).toBe(true);
    expect(isContainerGoneError(`  Error response from daemon: container ${LIVE_ID} is not running`)).toBe(true);
  });

  test('the CONTAINER ID is required — the pre-existing pinned-false case must stay false', () => {
    // This exact fixture is pinned in the e2f40d10 suite. The daemon always
    // names the container, so an id-less phrase is a command's own output (a
    // fixture, a grep hit, a diagnostic echo). Widening to accept it would
    // announce a phantom replacement for a command that actually ran.
    expect(isContainerGoneError('Error response from daemon: is not running')).toBe(false);
    expect(isContainerGoneError('Error response from daemon: is not running', 1)).toBe(false);
    // A non-hex "id" is likewise not the daemon's own line.
    expect(isContainerGoneError('Error response from daemon: container digby-code-abc is not running')).toBe(false);
    // Too short to be a docker id (the daemon prints the full 64 hex).
    expect(isContainerGoneError('Error response from daemon: container abc123 is not running')).toBe(false);
  });

  test('a command that merely PRINTS the phrase never fires', () => {
    expect(isContainerGoneError(
      `grep -rn "is not running" backend/src\nbackend/x.ts:3: container ${LIVE_ID} is not running`,
    )).toBe(false);
    // exit 0 wins: a successful command cannot have been refused by the daemon.
    expect(isContainerGoneError(stoppedStderr(), 0)).toBe(false);
    // The daemon line not at the start — a cat of a log, a jest diagnostic.
    expect(isContainerGoneError(`  ok 12 - ${stoppedStderr()}`, 1)).toBe(false);
  });

  test('the alphabet is HEX only — a mixed-case name is not a docker id', () => {
    // Docker prints lowercase hex. `ABCDEF…` in this position is a command's
    // own rendering of a name, not the daemon's id.
    expect(isContainerGoneError('Error response from daemon: container ABCDEF1234567890abcdef is not running')).toBe(false);
  });

  test('isContainerStoppedError names ONLY the stopped dialect', () => {
    expect(isContainerStoppedError(stoppedStderr())).toBe(true);
    expect(isContainerStoppedError(stoppedStderr(), 1)).toBe(true);
    // A REMOVAL is a gone-error but NOT a stopped-error — this asymmetry is
    // what selects the two different addendum wordings.
    expect(isContainerStoppedError(`Error response from daemon: No such container: ${CONTAINER}`)).toBe(false);
    expect(isContainerGoneError(`Error response from daemon: No such container: ${CONTAINER}`)).toBe(true);
    expect(isContainerStoppedError('bash: foo: command not found')).toBe(false);
    expect(isContainerStoppedError(stoppedStderr(), 0)).toBe(false);
    expect(isContainerStoppedError(undefined)).toBe(false);
  });
});

// ── (2) execInContainer end-to-end: recovery + honest wording ───────────────
describe('execInContainer — a STOPPED container recovers and says the layer survived (d9dc0145)', () => {
  function route(args: string[], state: { commandExecs: number; firstError: () => any }) {
    if (args[0] === 'info') return { ok: 'ok' };
    if (args[0] === 'ps') return { ok: '' };
    if (args[0] === 'run') return { ok: '' };
    if (args[0] === 'rm') return { ok: '' };
    if (args[0] === 'cp') return { ok: '' };
    if (args[0] === 'exec') {
      if (args.includes('-u') && args.includes('0')) return { ok: '' };
      const cmd = args[args.length - 1];
      if (cmd === 'git' || args.includes('git') || cmd === 'command -v gh >/dev/null 2>&1') return { ok: '' };
      if (cmd === 'git rev-parse HEAD') return { ok: 'HEAD' };
      state.commandExecs += 1;
      // 1st: the dead container. Any later exec is on the re-provisioned one.
      if (state.commandExecs === 1) return { fail: state.firstError() };
      return { ok: 'hi from the re-provisioned container\n' };
    }
    return { ok: '' };
  }

  function installRouter(state: { commandExecs: number; firstError: () => any }) {
    execFileMock.mockImplementation((cmd: string, args: string[], _o: any, cb: any) => {
      if (cmd !== 'docker') return cb(null, { stdout: '', stderr: '' });
      const out = route(args, state);
      if (out.fail) return cb(out.fail, { stdout: '', stderr: out.fail.stderr });
      return cb(null, { stdout: out.ok, stderr: '' });
    });
  }

  test('the reported loop is broken: one attempt, a rebind, and an explicit notice', async () => {
    const state = { commandExecs: 0, firstError: stoppedError };
    installRouter(state);

    const r = await execInContainer(SESSION, 'npm run close-out', '/wt', 5_000);

    // NOT silently re-run (same contract as the "No such container" path): the
    // command provably never started, so the LANE decides to re-run it.
    expect(state.commandExecs).toBe(1);
    expect(r.stderr).toContain('is not running');       // the daemon text is preserved
    expect(r.stderr).toContain('THIS COMMAND DID NOT RUN');
    expect(r.stderr).toContain('STOPPED');              // the honest verb, not "replaced"
    expect(r.stderr).not.toMatch(/was replaced \(a deploy/);
  });

  test('a STOPPED container tells the lane its ~/.ssh SURVIVED — it must not claim a loss', async () => {
    const state = { commandExecs: 0, firstError: stoppedError };
    installRouter(state);

    const r = await execInContainer(SESSION, 'ssh box', '/wt', 5_000);

    // `docker start` keeps the writable layer, so /tmp/.ssh is still on disk.
    expect(r.stderr).toContain('What DID survive');
    expect(r.stderr).toContain('/tmp/.ssh');
    expect(r.stderr).toContain('known_hosts');
    // THE FALSE CLAIM this ticket kills — the old text asserted an SSH loss for
    // every gone-container case, which is wrong for a stop.
    expect(r.stderr).not.toContain('Your SSH identity is gone too');
    expect(r.stderr).not.toContain('keys/config/known_hosts died with the old container');
    // It must still say what genuinely died: the PROCESSES.
    expect(r.stderr).toContain('start_background_process handles');
    // And it must not promise the layer blindly — a drifted-mount stopped
    // container is recreated rather than started (dev-container.service).
    expect(r.stderr).toContain('VERIFY don\'t assume');
    expect(r.stderr).toContain('ls -a /tmp/.ssh');
  });

  test('a REMOVED container still reports the layer (and the SSH identity) as LOST', async () => {
    const state = { commandExecs: 0, firstError: goneError };
    installRouter(state);

    const r = await execInContainer(SESSION, 'ssh box', '/wt', 5_000);

    // A removal really does take the writable layer with it — this branch must
    // NOT regress into the optimistic wording.
    expect(r.stderr).toContain('THIS COMMAND DID NOT RUN');
    expect(r.stderr).toContain('Your SSH identity is gone too');
    expect(r.stderr).toContain('keys/config/known_hosts died with the old container');
    expect(r.stderr).not.toContain('What DID survive: the container\'s writable layer');
    expect(r.stderr).not.toContain('STOPPED');
  });

  test('the two profiles are mutually exclusive — an ordinary failure gets NEITHER notice', async () => {
    let commandExecs = 0;
    execFileMock.mockImplementation((_c: string, args: string[], _o: any, cb: any) => {
      if (args[0] === 'info') return cb(null, { stdout: 'ok', stderr: '' });
      if (args[0] !== 'exec') return cb(null, { stdout: '', stderr: '' });
      commandExecs += 1;
      const err = Object.assign(new Error('exit 127'), {
        code: 127, stdout: '', stderr: 'bash: nope: command not found',
      });
      return cb(err, { stdout: '', stderr: err.stderr });
    });

    const r = await execInContainer(SESSION, 'nope', '/wt', 5_000);
    expect(commandExecs).toBe(1);
    expect(r.stderr).toContain('command not found');
    expect(r.stderr).not.toContain('THIS COMMAND DID NOT RUN');
    expect(r.stderr).not.toContain('What DID survive');
  });
});
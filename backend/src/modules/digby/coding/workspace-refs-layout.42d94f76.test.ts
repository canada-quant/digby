/**
 * DETECTOR-RECALL REPLAY — ticket 42d94f76 (2026-11-12).
 *
 * TWO consecutive coding lanes on one web box died at workspace provisioning,
 * before their first tool call:
 *
 *   Workspace provisioning failed: Command failed: git worktree add -b
 *   digby/session-2efbaf46 /app/coding-workspaces/worktrees/2efbaf46-… HEAD
 *   Preparing worktree (new branch 'digby/session-2efbaf46')
 *   fatal: cannot lock ref 'refs/heads/digby/session-2efbaf46':
 *          unable to create directory for ./refs/heads/digby/session-2efbaf46
 *
 * Every session branch lives under `refs/heads/digby/`, so ONE broken entry in
 * that NAMESPACE kills every new lane on the box. The reporter's reading
 * ("refs/heads/digby exists as a FILE instead of a directory") was close but
 * not exact; reproduced against real git, the exact fatal string comes from
 * git's mkdir of the ref's parent directory failing, in three repairable
 * shapes — each replayed below against REAL git:
 *
 *   1. `refs/heads` itself is not writable (ownership/umask drift)
 *      → "unable to create directory for ./refs/heads/digby/session-…"
 *   2. `refs/heads/digby` is a DANGLING SYMLINK
 *      → the SAME "unable to create directory for …" string
 *   3. a branch literally named `digby` exists (loose file or packed)
 *      → "'refs/heads/digby' exists; cannot create 'refs/heads/digby/session-…'"
 *
 * `healRefsHeadsLayout` repairs each in place and the add retries ONCE; a
 * mirror we cannot repair still surfaces git's own error verbatim. Part (b) of
 * the ticket — the first failure's transcript showed only "Preparing worktree
 * (new br…" — is `leadWithGitCause`, which puts the `fatal:` line first so the
 * downstream 440-char slice keeps the CAUSE instead of progress chatter.
 *
 * CODING_WORKSPACE_ROOT / CODING_ENV_ROOT are overridden BEFORE the module is
 * required (both are read at module load), so mirrors + worktrees land in tmp.
 */

import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { execFileSync } from 'child_process';

const ROOT = fs.mkdtempSync(path.join(os.tmpdir(), 'digby-ws-refs-42d94f76-'));
process.env.CODING_WORKSPACE_ROOT = ROOT;
const ENV_ROOT = fs.mkdtempSync(path.join(os.tmpdir(), 'digby-ws-refs-env-'));
process.env.CODING_ENV_ROOT = ENV_ROOT;

jest.mock('../../../utils/logger', () => ({
  __esModule: true,
  default: { info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() },
}));
jest.mock('../../../config/redis', () => ({
  __esModule: true,
  default: { set: jest.fn(async () => 'OK'), eval: jest.fn(async () => 1) },
}));

const ws = require('./workspace.service') as typeof import('./workspace.service');
const loggerMock = require('../../../utils/logger').default as { warn: jest.Mock };

const git = (args: string[], cwd: string): string =>
  execFileSync('git', args, {
    cwd,
    encoding: 'utf8',
    env: { ...process.env, GIT_CONFIG_NOSYSTEM: '1', GIT_TERMINAL_PROMPT: '0' },
  }).trim();

let remote: string;
/** Root ignores permission bits, so the chmod shape can only be replayed as non-root. */
const canReplayPermBits = process.getuid?.() !== 0;

beforeAll(() => {
  const seed = path.join(ROOT, 'seed');
  fs.mkdirSync(seed, { recursive: true });
  git(['init', '-b', 'main'], seed);
  fs.writeFileSync(path.join(seed, 'a.txt'), 'one\n');
  git(['add', '-A'], seed);
  git(['-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-m', 'init'], seed);
  remote = path.join(ROOT, 'remote.git');
  git(['clone', '--bare', seed, remote], ROOT);
}, 30_000);

afterAll(() => {
  fs.rmSync(ROOT, { recursive: true, force: true });
  fs.rmSync(ENV_ROOT, { recursive: true, force: true });
});

beforeEach(() => {
  loggerMock.warn.mockClear();
});

/**
 * Provision one session for `projectId`, leaving the shared mirror on disk —
 * the production shape (mirror already exists when the failing lane arrives).
 */
async function seedMirror(projectId: string): Promise<{ mirror: string }> {
  await ws.ensureWorktree(projectId, 'warmup', remote, 'main', 'digby/session-warmup', null);
  const mirror = ws.repoMirrorPath(projectId);
  return { mirror };
}

const healedWarns = (): string[] =>
  loggerMock.warn.mock.calls
    .map(c => String(c[0]))
    .filter(m => /repaired a broken refs\/heads layout/.test(m));

describe('ticket 42d94f76 — a broken refs/heads/digby namespace self-heals at provisioning', () => {
  // ── shape 2: refs/heads/digby is a DANGLING SYMLINK ──────────────────────
  test('dangling symlink at refs/heads/digby (the exact "unable to create directory" string) is repaired', async () => {
    const projectId = 'proj-42d94f76-symlink';
    const { mirror } = await seedMirror(projectId);

    const heads = path.join(mirror, 'refs', 'heads');
    fs.rmSync(path.join(heads, 'digby'), { recursive: true, force: true });
    fs.symlinkSync('/nonexistent-digby-refs-target', path.join(heads, 'digby'));
    expect(fs.lstatSync(path.join(heads, 'digby')).isSymbolicLink()).toBe(true);

    // The PRE-FIX true positive: real git dies with the ticket's exact fatal.
    const raw = (() => {
      try {
        git(['worktree', 'add', '-b', 'digby/session-probe', path.join(ROOT, 'wt-probe'), 'main'], mirror);
        return '';
      } catch (e: any) {
        return String(e.stderr ?? e.message ?? '');
      }
    })();
    expect(raw).toContain('unable to create directory for ./refs/heads/digby/session-probe');

    // Post-fix: the SAME mirror provisions a fresh lane.
    const wt = await ws.ensureWorktree(projectId, 's-symlink', remote, 'main', 'digby/session-s-symlink', null);
    expect(fs.existsSync(path.join(wt, 'a.txt'))).toBe(true);
    expect(fs.lstatSync(path.join(heads, 'digby')).isDirectory()).toBe(true);
    expect(fs.lstatSync(path.join(heads, 'digby')).isSymbolicLink()).toBe(false);
    expect(healedWarns().join('\n')).toMatch(/replaced dangling symlink refs\/heads\/digby/);
  }, 60_000);

  // ── shape 3: a branch literally named `digby` blocks the namespace ────────
  test('a colliding branch named digby (loose ref file) is moved aside, not lost', async () => {
    const projectId = 'proj-42d94f76-collide';
    const { mirror } = await seedMirror(projectId);
    const heads = path.join(mirror, 'refs', 'heads');

    fs.rmSync(path.join(heads, 'digby'), { recursive: true, force: true });
    git(['branch', 'digby', 'main'], mirror); // loose ref FILE at refs/heads/digby
    expect(fs.lstatSync(path.join(heads, 'digby')).isFile()).toBe(true);

    // The PRE-FIX true positive for this shape.
    const raw = (() => {
      try {
        git(['worktree', 'add', '-b', 'digby/session-probe2', path.join(ROOT, 'wt-probe2'), 'main'], mirror);
        return '';
      } catch (e: any) {
        return String(e.stderr ?? e.message ?? '');
      }
    })();
    expect(raw).toMatch(/'refs\/heads\/digby' exists; cannot create/);

    const wt = await ws.ensureWorktree(projectId, 's-collide', remote, 'main', 'digby/session-s-collide', null);
    expect(fs.existsSync(path.join(wt, 'a.txt'))).toBe(true);
    // Moved aside (recoverable), never deleted.
    const aside = fs.readdirSync(heads).filter(n => n.startsWith('digby-healed-'));
    expect(aside).toHaveLength(1);
    expect(healedWarns().join('\n')).toMatch(/moved colliding branch digby/);
  }, 60_000);

  // ── shape 1: refs/heads itself is not writable ───────────────────────────
  const permTest = canReplayPermBits ? test : test.skip;
  permTest('an unwritable refs/heads (ownership/umask drift) is made writable and the add retried', async () => {
    const projectId = 'proj-42d94f76-perm';
    const { mirror } = await seedMirror(projectId);
    const heads = path.join(mirror, 'refs', 'heads');
    fs.rmSync(path.join(heads, 'digby'), { recursive: true, force: true });

    fs.chmodSync(heads, 0o555);
    try {
      // The PRE-FIX true positive: the ticket's exact fatal string.
      const raw = (() => {
        try {
          git(['worktree', 'add', '-b', 'digby/session-probe3', path.join(ROOT, 'wt-probe3'), 'main'], mirror);
          return '';
        } catch (e: any) {
          return String(e.stderr ?? e.message ?? '');
        }
      })();
      expect(raw).toContain('unable to create directory for ./refs/heads/digby/session-probe3');

      const wt = await ws.ensureWorktree(projectId, 's-perm', remote, 'main', 'digby/session-s-perm', null);
      expect(fs.existsSync(path.join(wt, 'a.txt'))).toBe(true);
      expect(fs.statSync(heads).mode & 0o200).toBeTruthy();
      expect(healedWarns().join('\n')).toMatch(/made refs\/heads writable/);
    } finally {
      fs.chmodSync(heads, 0o755);
    }
  }, 60_000);

  // ── shape 4: a REFLOG FILE at logs/refs/heads/digby (found in review) ────
  // Moving the branch aside does not help if the reflog namespace is a file:
  // git then dies with a DIFFERENT fatal ("unable to append to
  // './logs/refs/heads/digby/session-…': Not a directory"), so this shape is
  // replayed on its own — it is a fourth repairable class, not a variant.
  test('a reflog FILE at logs/refs/heads/digby is moved aside (never deleted)', async () => {
    const projectId = 'proj-42d94f76-reflog';
    const { mirror } = await seedMirror(projectId);
    const heads = path.join(mirror, 'refs', 'heads');
    const logsNs = path.join(mirror, 'logs', 'refs', 'heads', 'digby');

    fs.rmSync(path.join(heads, 'digby'), { recursive: true, force: true });
    fs.mkdirSync(path.dirname(logsNs), { recursive: true });
    fs.rmSync(logsNs, { recursive: true, force: true });
    fs.writeFileSync(logsNs, '0000000 1111111 probe <p@p> 1700000000 +0000\tbranch: Created from main\n');

    // The PRE-FIX true positive for this shape (a DIFFERENT fatal string).
    const raw = (() => {
      try {
        git(['worktree', 'add', '-b', 'digby/session-probe4', path.join(ROOT, 'wt-probe4'), 'main'], mirror);
        return '';
      } catch (e: any) {
        return String(e.stderr ?? e.message ?? '');
      }
    })();
    expect(raw).toMatch(/unable to append to '.*logs\/refs\/.*': Not a directory/);

    const wt = await ws.ensureWorktree(projectId, 's-reflog', remote, 'main', 'digby/session-s-reflog', null);
    expect(fs.existsSync(path.join(wt, 'a.txt'))).toBe(true);
    // The blocking reflog FILE is gone from that path (renamed aside, not
    // deleted). We do NOT assert a directory now exists there: this mirror is
    // bare and core.logAllRefUpdates is off, so git recreates the reflog path
    // only when it writes one.
    expect(fs.existsSync(logsNs)).toBe(false);
    const asideLogs = fs.readdirSync(path.dirname(logsNs)).filter(n => n.startsWith('digby-healed-'));
    expect(asideLogs).toHaveLength(1); // renamed aside, not deleted
    expect(healedWarns().join('\n')).toMatch(/moved reflog file logs\/refs\/heads\/digby aside/);
  }, 60_000);

  // ── a HEALTHY mirror is left alone (no spurious repairs on the hot path) ──
  test('a healthy mirror provisions without any repair (heal is a no-op)', async () => {
    const projectId = 'proj-42d94f76-healthy';
    await seedMirror(projectId);
    const wt = await ws.ensureWorktree(projectId, 's-healthy', remote, 'main', 'digby/session-s-healthy', null);
    expect(fs.existsSync(path.join(wt, 'a.txt'))).toBe(true);
    expect(healedWarns()).toEqual([]);
  }, 60_000);
});

describe('ticket 42d94f76 (b) — git’s CAUSE line leads the surfaced reason', () => {
  test('leadWithGitCause moves the fatal line ahead of progress chatter, idempotently', () => {
    // The ticket's SECOND failure, verbatim (it is the informative one): the
    // execFile message puts argv first, progress chatter second, and the
    // diagnosis LAST — so any front-biased cut or summary loses the cause.
    const raw = [
      'Command failed: git worktree add -b digby/session-2efbaf46 /app/coding-workspaces/worktrees/2efbaf46-75a5-4d0a-9901-2f7c425d9898 HEAD',
      "Preparing worktree (new branch 'digby/session-2efbaf46')",
      "fatal: cannot lock ref 'refs/heads/digby/session-2efbaf46': unable to create directory for ./refs/heads/digby/session-2efbaf46",
    ].join('\n');

    const lead = ws.leadWithGitCause(raw);
    expect(lead.split('\n')[0]).toBe(
      "fatal: cannot lock ref 'refs/heads/digby/session-2efbaf46': unable to create directory for ./refs/heads/digby/session-2efbaf46",
    );
    // Nothing is dropped — the argv + progress line survive below the cause.
    expect(lead).toContain('Command failed: git worktree add -b digby/session-2efbaf46');
    expect(lead).toContain("Preparing worktree (new branch 'digby/session-2efbaf46')");
    // Idempotent (a second pass changes nothing).
    expect(ws.leadWithGitCause(lead)).toBe(lead);
  });

  test('a front-biased cap keeps the cause only when the cause leads', () => {
    // PROPERTY (synthetic, not a prod replay): whenever a surface keeps only
    // the first N chars of the message — the shape that produced the
    // "Preparing worktree (new br…" reading — a fatal line sitting past N is
    // lost unless it leads. The real fix is the reordering, not a bigger cap.
    const cap = 440;
    const preamble = [
      'Command failed: git worktree add -b digby/session-4b6bd769-dc18-4382-a611-6f06b34f422b /app/coding-workspaces/worktrees/4b6bd769-dc18-4382-a611-6f06b34f422b HEAD',
      "Preparing worktree (new branch 'digby/session-4b6bd769-dc18-4382-a611-6f06b34f422b')",
      "HEAD is now at 3ee62cf chore: land the batch train",
      "Preparing worktree (checking out branch 'digby/session-4b6bd769-dc18-4382-a611-6f06b34f422b')",
      'Updating files: 100% (1284/1284), done.',
      'Filtering content: 100% (37/37), done.',
    ].join('\n');
    const raw = `${preamble}\nfatal: cannot lock ref 'refs/heads/digby/session-4b6bd769': unable to create directory for ./refs/heads/digby/session-4b6bd769`;
    expect(raw.indexOf('fatal:')).toBeGreaterThan(cap); // the cause is past the cap…
    expect(raw.slice(0, cap)).not.toContain('unable to create directory'); // …and lost

    const lead = ws.leadWithGitCause(raw);
    expect(lead.slice(0, cap)).toContain('unable to create directory'); // kept
  });

  test('messages without a fatal/error line pass through untouched', () => {
    const plain = 'Workspace provisioning failed: project has no repoUrl and its local mirror is missing';
    expect(ws.leadWithGitCause(plain)).toBe(plain);
    expect(ws.leadWithGitCause('')).toBe('');
  });
});

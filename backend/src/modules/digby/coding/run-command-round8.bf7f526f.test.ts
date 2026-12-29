/**
 * Ticket bf7f526f — ROUND 8: the findings the round-7 independent review and the
 * review addendum confirmed at head `24efb242` (comments
 * 7612349455 and 7612519129, ticket adminNote 2026-12-11T06:38Z), each closed
 * here and pinned.
 *
 *   F1  Unknown gh verbs failed OPEN: `isReadCall` treated a missing subcommand
 *       as help-only, so the BARE `gh co` (gh's own default alias for
 *       `pr checkout`) and a bare configured `m` (an alias can carry its own
 *       arguments: `m = pr merge 4105`) passed as reads — the original incident
 *       class under another name. (With an ARGUMENT the word was already refused
 *       — the argument sat where a read verb goes and was not one: a CONTROL in
 *       R1.) Now the command word must be a built-in of the gh
 *       build (read back from `gh help`, gh 2.100.0). For a worker that cannot
 *       write the worktree the posture guard refuses it with the switch on OR
 *       off (R1); for every worker that may not publish it is a hidden publish —
 *       the command it stands for is not on the command line and may be a merge
 *       (R2). Ground truth probed at gh 2.100.0 with an isolated GH_CONFIG_DIR:
 *       `gh alias set` refuses to shadow a built-in even with `--clobber`
 *       ("already a gh command or extension"), so refusing every unknown word
 *       closes the whole configured-alias class without reading anyone's config.
 *   F2  Local-write / command-launch forms were accepted with the switch armed:
 *       `gh release download -O FILE`, `xxd in out`, `less '+!id' file`,
 *       `sort -oFILE` (glued), `git merge-tree --write-tree`. Refused now for a
 *       writesWorktree:false worker (R3), with the same-class forms beside them.
 *   ADDENDUM  `git ls-remote --upload-pack='…'` launches an arbitrary program and
 *       returned ok:true under the armed classifier. git starts the named program
 *       as its transport helper — read back with a real argv probe at git 2.39.5:
 *       `GIT_TRACE=1 git ls-remote --upload-pack=$P/argv.sh $P/repo` logs
 *       `run_command: … '$P/argv.sh' '$P/repo''` and the program's argv[0] is the
 *       value; a value with a space is spliced into a shell command
 *       (`'$P/prog --extra' '$P/repo''`), so the value is attacker-controlled
 *       shell text. (`-u` is NOT an ls-remote option at 2.39.5 — `error: unknown
 *       switch 'u'`; it is fetch's short form, and fetch is not a read verb.)
 *       Fixed at the CLASS level: the options of a git read verb are matched by
 *       name OR ABBREVIATION, because git accepts any unambiguous prefix and the
 *       round-7 rules matched exactly — `git grep --open foo` and
 *       `git config --ed` (an editor) ran, and `git config --rem alias` removed a
 *       whole section (each read back at git 2.39.5). The walk of the read-verb
 *       table against `git <verb> -h` at 2.39.5 and the shared diff parser:
 *         - names a program in its VALUE: ls-remote (--upload-pack, --exec),
 *           grep (--open-files-in-pager, short -O);
 *         - turns ON a program named in the configuration: cat-file (--textconv,
 *           --filters), diff / diff-tree / log / show (--ext-diff, --textconv),
 *           grep (--textconv);
 *         - writes a file, objects, or opens an editor: every verb (--output),
 *           fsck (--lost-found), merge-tree (--write-tree), config (-e, --edit)
 *           and its write actions;
 *         - NONE of those: status, shortlog, blame, annotate, rev-parse,
 *           rev-list, merge-base, ls-files, ls-tree, describe, name-rev,
 *           show-ref, for-each-ref, cherry, patch-id, check-ignore, check-attr,
 *           check-mailmap, count-objects, var, version.
 *       Out of scope, as the module documents: a program the CONFIGURATION on
 *       disk names (a pager, a hook, gpg for verify-commit, the viewer of
 *       `git help`) — the plain form of the read runs it too.
 *   F3  Red-proof coverage: the percent-encoded merge candidate had a shell-spy
 *       test for the worktree-writing worker only — R7 below adds the
 *       BOTH-posture shell-spy rows; and every row this round closes is proven
 *       RED at the pre-fix source (see RED PROOF below).
 *
 * WHAT STAYS (controls): the conductor's two families (a pipe into a shell
 * behind a pass-through wrapper; a conditional include in
 * GIT_CONFIG_PARAMETERS) and the NUL verb stay closed for EVERY worker, switch
 * or not (R8); the blocklist stays as defense in depth and answers first; the
 * switch stays observe-only by default (R6: unset = the command runs with one
 * would-refuse strike); a worktree-writing worker is NOT under the default-deny.
 *
 * RED PROOF (the procedure of the learnings file): with
 * `run-command-remote-write.ts` and `run-command-readonly-allow.ts` restored to
 * `24efb242` and this file and the round-7 file kept, 122 rows FAIL and 552 pass
 * (this file, plus the one round-7 row that took the two-argument
 * `git merge-tree` for a read). The failing rows: R1 13, R2 7, R3 61, R5 34,
 * R6 6 and that round-7 row — every one a row this round closes. Every row that
 * passes there is a CONTROL (titled so: a command already refused before this
 * round — the unknown gh word WITH an argument, the full spelling of an option
 * round 8 now also matches by abbreviation, the program-naming keys passed as
 * global options), a plain read that must keep running (R4), or the both-posture
 * spy for a candidate the publish guard already refused (R7). No row carrying
 * CONTROL fails there. With the fix restored every row passes: 858 across this
 * file and the three round-1–7 files.
 *
 * `<owner>/<repo>` below are placeholders for the repository of the incident.
 */

jest.mock('../../../utils/logger', () => ({
  __esModule: true,
  default: { info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() },
}));
jest.mock('../platform/platform.service', () => ({ __esModule: true }));
jest.mock('../../../middleware/agent-auth', () => ({
  __esModule: true,
  AGENT_TOKEN_SCOPES: ['chats:read', 'chats:write', 'folders:read', 'folders:write', 'schedules:write', 'code:run'] as const,
}));
jest.mock('../feedback/feedback.service', () => ({
  __esModule: true,
  FEEDBACK_TYPES: ['feature_request', 'bug_report', 'general_feedback', 'mishap', 'enhancement', 'research_idea'],
}));
jest.mock('../memory/context-store', () => ({
  __esModule: true,
  storeGet: jest.fn(async () => null),
  storePut: jest.fn(async () => {}),
}));
jest.mock('./coding-retrieval.service', () => ({
  __esModule: true,
  searchMemory: jest.fn(async () => []),
  storeFindings: jest.fn(async () => 0),
  clearSessionMemory: jest.fn(async () => {}),
  buildSessionMemoryInventory: jest.fn(async () => ''),
}));
const mockRecordLoopMetric: jest.Mock = jest.fn();
jest.mock('../platform/loop-metrics.service', () => ({
  __esModule: true,
  recordLoopMetric: (...a: any[]) => mockRecordLoopMetric(...a),
  LOOP_METRIC_KINDS: {
    CODING_RETRIEVAL_USAGE: 'coding_retrieval_usage', CODING_RETRIEVAL_HITS: 'coding_retrieval_hits',
    MERGE_SIZE_GUARD: 'merge_size_guard', GUARD_STRIKE: 'guard_strike', GUARD_MISS: 'guard_miss',
  },
}));
// Background rail unavailable → run_command falls through to ctx.execShell
// (the observable seam for "did anything execute").
jest.mock('./process.service', () => ({
  __esModule: true,
  startBackgroundProcess: jest.fn(async () => null),
  waitForProcessOutput: jest.fn(),
  readProcessOutput: jest.fn(),
  releaseHandle: jest.fn(),
  stopProcess: jest.fn(),
  listProcesses: jest.fn(),
  processSnapshot: jest.fn(() => []),
}));
jest.mock('./code-index.service', () => ({
  __esModule: true,
  searchCodeSemantic: jest.fn(async () => []),
  syncCodeIndex: jest.fn(async () => ({ changed: 0, removed: 0, skipped: true })),
  kickCodeIndexSync: jest.fn(),
}));

import { readFileSync } from 'fs';
import { join } from 'path';
import { detectPublishIntent, executeCodingTool, ToolContext } from './tools';
import { detectGhRemoteWrite, workerPostureOf, type WorkerPosture } from './run-command-remote-write';
import { classifyReadOnlyCommand, READ_ONLY_DENY_ENFORCE_ENV } from './run-command-readonly-allow';

const OWNER_REPO = 'octo/widgets';

/** The real built-in roles' postures — the replay must follow the role definitions, not copies of them. */
function builtinPosture(name: string): WorkerPosture {
  const raw = JSON.parse(readFileSync(join(__dirname, 'roles', 'builtin-roles.json'), 'utf-8')) as { roles?: unknown[] };
  const list = (Array.isArray(raw) ? raw : raw.roles ?? []) as Array<{ name: string; permissions: { publish: boolean; writesWorktree: boolean } }>;
  const role = list.find((r) => r.name === name);
  if (!role) throw new Error(`no built-in role named ${name}`);
  const posture = workerPostureOf(role);
  if (!posture) throw new Error(`no posture for ${name}`);
  return posture;
}
const REVIEWER = builtinPosture('reviewer');
const VERIFIER = builtinPosture('verifier');
const CODER = builtinPosture('coder');

const mkCtx = (posture?: WorkerPosture) => {
  const execShell = jest.fn(async () => ({ stdout: 'done', stderr: '' }));
  const ctx = {
    worktree: '/tmp/wt', sessionId: 'sess-1', userId: 'u1', runId: 'run-1', permissionMode: 'auto',
    emit: jest.fn(), alwaysAllow: new Set<string>(),
    requestApproval: async () => 'allow' as const,
    execShell,
    userTurnAt: undefined,
    ...(posture ? { workerPosture: posture } : {}),
  } as unknown as ToolContext;
  return { ctx, execShell };
};

const PUBLISH_REFUSED = /^\[command REFUSED — publish guard\] NOTHING was executed\./;
const READ_ONLY_REFUSED = /^\[command REFUSED — read-only worker\] NOTHING was executed\./;
const SEAM = 'run_command_read_only';

type Envelope = { reason: string; matched: string; worker: string; message: string; detail?: string };

/** Runs `command` with the switch set as asked, and restores the environment. */
async function run(command: string, posture?: WorkerPosture, enforce = false): Promise<{ out: string; execShell: jest.Mock }> {
  const { ctx, execShell } = mkCtx(posture);
  mockRecordLoopMetric.mockClear();
  const before = process.env[READ_ONLY_DENY_ENFORCE_ENV];
  if (enforce) process.env[READ_ONLY_DENY_ENFORCE_ENV] = '1';
  else delete process.env[READ_ONLY_DENY_ENFORCE_ENV];
  try {
    const out = await executeCodingTool(ctx, 'run_command', { command });
    return { out: String(out), execShell };
  } finally {
    if (before === undefined) delete process.env[READ_ONLY_DENY_ENFORCE_ENV];
    else process.env[READ_ONLY_DENY_ENFORCE_ENV] = before;
  }
}

/** The meta of every guard strike recorded with this seam. */
function strikes(seam: string): Array<Record<string, unknown>> {
  return mockRecordLoopMetric.mock.calls
    .map(([metric]) => metric as { kind?: string; meta?: Record<string, unknown> })
    .filter((metric) => metric?.kind === 'guard_strike' && metric.meta?.seam === seam)
    .map((metric) => metric.meta as Record<string, unknown>);
}

/** The parsed envelope of a refusal. */
function envelopeOf(out: string): Envelope {
  return JSON.parse(out.slice(out.indexOf('{'))) as Envelope;
}

/** Refused by the publish guard — the blocklist, whatever the switch says: the shell never ran. */
async function expectPublishRefused(command: string, posture: WorkerPosture, matched: string, enforce = false): Promise<void> {
  const { out, execShell } = await run(command, posture, enforce);
  expect(out).toMatch(PUBLISH_REFUSED);
  expect(out).not.toMatch(READ_ONLY_REFUSED);
  const envelope = envelopeOf(out);
  expect(envelope.reason).toBe('run_command_publish_guard');
  expect(envelope.matched).toBe(matched);
  expect(envelope.worker).toBe(posture.role);
  expect(execShell).not.toHaveBeenCalled();
  expect(strikes(SEAM)).toEqual([]); // the blocklist answered first: the default-deny was never reached
}

/**
 * Refused with the switch ON, before anything ran. The blocklist (the publish
 * guard) answers FIRST when it matches — defense in depth — so a command it
 * names is refused in ITS envelope; only a command the blocklist does not name
 * reaches the default-deny, and then the envelope is the read-only one.
 */
async function expectReadOnlyRefused(command: string, posture: WorkerPosture, reason: string): Promise<void> {
  const { out, execShell } = await run(command, posture, true);
  expect(out).toMatch(READ_ONLY_REFUSED);
  const envelope = envelopeOf(out);
  expect(envelope.reason).toBe('run_command_read_only_worker');
  expect(envelope.matched).toBe(reason);
  expect(envelope.worker).toBe(posture.role);
  expect(envelope.message).toContain('refused before anything ran');
  expect(execShell).not.toHaveBeenCalled();
  expect(strikes(SEAM)).toEqual([expect.objectContaining({ seam: SEAM, state: 'refused', matched: reason, worker: posture.role })]);
}

/** Ran: the shell ran exactly once, nothing was refused. */
async function expectExecuted(command: string, posture?: WorkerPosture, enforce = false): Promise<void> {
  const { out, execShell } = await run(command, posture, enforce);
  expect(out).toMatch(/^\[command OK\]/);
  expect(out).not.toMatch(/REFUSED/);
  expect(execShell).toHaveBeenCalledTimes(1);
  expect(strikes(SEAM)).toEqual([]);
}

// ── R1 / R2: a gh command word that is not a built-in ──────────────────────────

/**
 * The BARE forms — the shapes that ran at the pre-fix source. An alias can carry
 * its arguments (`m = pr merge 4105`), so the bare word is the incident class.
 */
const GH_UNKNOWN_WORDS: ReadonlyArray<readonly [string, string]> = [
  ['gh co', 'gh co'], // gh's own default alias: `pr checkout`
  ['gh m', 'gh m'], // a configured `m` may be `pr merge 4105` — the incident class
  ['gh shipit', 'gh shipit'], // an alias or an extension nobody can vouch for
  ['gh reference', 'gh reference'], // a help TOPIC, not a command — `gh help reference` is the read
];

/**
 * Already refused before this round: with an ARGUMENT the unknown word's first
 * argument sat where a read verb goes and was not one (`gh co 4114`), and a
 * built-in given a non-read verb is not a read (`gh browse 4114 --web`).
 */
const GH_POSTURE_CONTROLS: ReadonlyArray<readonly [string, string]> = [
  ['gh co 4114', 'gh co 4114'],
  ['gh m 4114', 'gh m 4114'],
  ['gh browse 4114 --web', 'gh browse 4114'], // a browser launch; `4114` is not a read verb of `browse`
  ['gh copilot suggest "merge the pr"', 'gh copilot suggest'], // runs the Copilot CLI
];

const GH_POSTURE_ROWS: ReadonlyArray<readonly [string, string]> = [...GH_UNKNOWN_WORDS, ...GH_POSTURE_CONTROLS];

describe('ticket bf7f526f round 8 — R1: an unknown gh word is not a read — refused for a read-only worker with the switch ON or OFF', () => {
  it('the split is real: these are NOT publish intent, and the posture guard names each one', () => {
    for (const [command, matched] of GH_POSTURE_ROWS) {
      expect([command, detectPublishIntent(command)]).toEqual([command, null]);
      expect([command, detectGhRemoteWrite(command)?.what]).toEqual([command, matched]);
    }
  });

  it.each(GH_UNKNOWN_WORDS)('reviewer — publish guard refuses, shell never called, switch OFF (%s)', async (command, matched) => {
    await expectPublishRefused(command, REVIEWER, matched, false);
  });
  it.each(GH_UNKNOWN_WORDS)('verifier — publish guard refuses, shell never called, switch OFF (%s)', async (command, matched) => {
    await expectPublishRefused(command, VERIFIER, matched, false);
  });
  it.each(GH_UNKNOWN_WORDS)('reviewer — same with the switch ON; the default-deny is never reached (%s)', async (command, matched) => {
    await expectPublishRefused(command, REVIEWER, matched, true);
  });

  it.each(GH_POSTURE_CONTROLS)('CONTROL — with an argument the word was already refused before this round (%s)', async (command, matched) => {
    for (const posture of [REVIEWER, VERIFIER]) {
      await expectPublishRefused(command, posture, matched, false);
      await expectPublishRefused(command, posture, matched, true);
    }
  });
});

describe('ticket bf7f526f round 8 — R2: an unknown gh word may stand for a merge — no worker that may not publish runs it', () => {
  // The unknown words, bare and with an argument (the argument sits where a read verb goes).
  const HIDDEN_ROWS: ReadonlyArray<readonly [string, string]> = [...GH_UNKNOWN_WORDS, ...GH_POSTURE_CONTROLS.slice(0, 2)];
  it.each(HIDDEN_ROWS)('worktree-WRITING worker — hidden publish, shell never called, switch OFF and ON (%s)', async (command, matched) => {
    for (const enforce of [false, true]) {
      const { out, execShell } = await run(command, CODER, enforce);
      expect(out).toMatch(PUBLISH_REFUSED);
      const envelope = envelopeOf(out);
      expect(envelope.reason).toBe('run_command_publish_guard');
      expect(envelope.matched).toBe(matched);
      expect(envelope.message).toContain('cannot be read from the command may be a merge');
      expect(execShell).not.toHaveBeenCalled();
      expect(strikes(SEAM)).toEqual([]);
    }
  });

  it('CONTROL — the built-in spellings are reads on GitHub\'s side: `gh pr checkout` / `gh pr view`', async () => {
    // Not publish intent, not an unknown word. (A read-only worker does not check out: `checkout` is not a read verb.)
    for (const command of ['gh pr checkout 4114', 'gh pr view 4114']) {
      expect(detectPublishIntent(command)).toBeNull();
      expect(detectGhRemoteWrite('gh pr view 4114')).toBeNull();
    }
    await expectExecuted('gh pr checkout 4114', CODER);
    await expectExecuted('gh pr view 4114', REVIEWER, true);
  });

  it('git config --rem alias — removing the alias section is publish intent for every worker (it was NOT before this round: the write table missed the abbreviation)', async () => {
    expect(detectPublishIntent('git config --rem alias')?.what).toBe('git alias definition');
    for (const posture of [REVIEWER, VERIFIER, CODER]) await expectPublishRefused('git config --rem alias', posture, 'git alias definition');
  });
});

// ── R3: local writes and program launches, refused with the switch armed ──────

/**
 * Rows the DEFAULT-DENY closes: the blocklist names none of them (asserted
 * below), the command RAN at the pre-fix source, and with the switch ON it is
 * refused before anything runs. The worktree-writing worker is not under the
 * default-deny (the round-7 decision) and keeps its local writes.
 */
const DEFAULT_DENY_ROWS: ReadonlyArray<readonly [string, string]> = [
  // F2 — a read on GitHub's side that still writes here, or launches something
  ['gh release download v1.0.0 -O out.tar.gz', 'gh'],
  ['gh release download v1.0.0', 'gh'],
  ['gh attestation download oci://example.invalid/x', 'gh'],
  ['gh browse', 'gh'], // opens a browser on this machine
  ['gh pr view 4114 --web', 'gh'],
  // F2 — a program that reads, given an output operand or a writing flag
  ['xxd notes.md out.bin', 'flag'], // the second operand is an output FILE
  ['xxd -l 32 notes.md out.bin', 'flag'],
  ['uniq notes.md out.txt', 'flag'],
  ["less '+!id' notes.md", 'flag'], // a pager initial command runs a shell command
  ["less '+G' notes.md", 'flag'], // fail closed on ANY initial command
  ['less -o log.txt notes.md', 'flag'],
  ['less -olog.txt notes.md', 'flag'],
  ['less --log-file=log.txt notes.md', 'flag'],
  ['sort -oout.txt notes.md', 'flag'], // the GLUED -o form round 7 missed
  ['tree -o listing.txt', 'flag'],
  ['file -C magic.mgc', 'flag'],
  // F2 — git
  ['git merge-tree --write-tree main feature', 'git'], // writes objects into the object database
  ['git merge-tree --write-t main feature', 'git'], // …by abbreviation too
  ['git merge-tree origin/main HEAD', 'git'], // the TWO-argument form is that mode without the flag (objects written)
  // ADDENDUM — a read verb whose option names a program git runs
  ["git ls-remote --upload-pack='touch /tmp/x' origin", 'git'],
  ['git ls-remote --upload-pack=/tmp/x origin', 'git'],
  ['git ls-remote --upload-pack /tmp/x origin', 'git'], // the value as a separate word
  ['git ls-remote --upl=/tmp/x origin', 'git'], // by abbreviation
  ['git ls-remote --exec=/tmp/x origin', 'git'],
  ['git grep --open foo', 'git'], // the abbreviation ran at the pre-fix source (the full spelling was refused: R4)
  ['git grep -O foo', 'git'],
  ['git grep -nO foo', 'git'], // a short cluster (the bare `-O` was refused: R4)
  // ADDENDUM — the same weakness in a write action: git took the abbreviation, the exact-match table did not
  ['git config --ed', 'git'], // opens an editor
  ['git config --rem user', 'git'], // removes a whole section (the `alias` section is already publish intent: R8)
  // a flag that turns on a program named in the configuration
  ['git diff --ext-diff', 'git'],
  ['git cat-file --filters HEAD', 'git'],
];

describe('ticket bf7f526f round 8 — R3: local writes and program launches, refused before anything ran (switch ON)', () => {
  it('CONTROL — the split is real: NONE of these rows is named by the blocklist — each is a DEFAULT-DENY row', () => {
    for (const [command] of DEFAULT_DENY_ROWS) {
      expect([command, detectPublishIntent(command)]).toEqual([command, null]);
      expect([command, detectGhRemoteWrite(command)]).toEqual([command, null]);
    }
  });

  it.each(DEFAULT_DENY_ROWS)('reviewer — refused before anything ran (%s)', async (command, reason) => {
    await expectReadOnlyRefused(command, REVIEWER, reason);
  });

  it.each(DEFAULT_DENY_ROWS)('verifier — refused before anything ran (%s)', async (command, reason) => {
    await expectReadOnlyRefused(command, VERIFIER, reason);
  });

  it('CONTROL — the worktree-writing worker is NOT under the default-deny: its local writes keep running (the round-7 decision; its hard guarantee is a read-only token)', async () => {
    await expectExecuted('gh release download v1.0.0', CODER, true);
    await expectExecuted('xxd notes.md out.bin', CODER, true);
    await expectExecuted('git merge-tree --write-tree main feature', CODER, true);
  });

  it('the refusal names the program and what was seen', async () => {
    const { out } = await run('git ls-remote --upload-pack=/tmp/x origin', REVIEWER, true);
    expect(envelopeOf(out).detail).toContain('--upload-pack');
    expect(envelopeOf(out).detail).toContain('names a program');
    const glued = await run('sort -oout.txt notes.md', REVIEWER, true);
    expect(envelopeOf(glued.out).detail).toContain('sort -oout.txt');
  });
});

// ── R4: reads that must keep running, and the controls that already refused ───

/** Plain reads: these must run with the switch ON, for both read-only workers, with no strike. */
const READ_ROWS: ReadonlyArray<string> = [
  // the conductor's controls
  'git ls-remote origin',
  'git ls-remote --heads origin',
  'git grep -n foo',
  // the other read verbs whose options were walked
  'git rev-list --filter=blob:none HEAD', // a plain read: `--filter` is not the cat-file `--filters`
  'git config --get user.name',
  'git config --list',
  'git log -1 --format=%H',
  'git show --stat HEAD',
  'git diff origin/main...HEAD',
  'git merge-tree main feature other', // the old three-argument form only prints
  // gh and the programs whose flags were tightened
  'gh pr view 4114 --json state,mergeable',
  'gh run view 48724944151 --log-failed',
  'gh release view v1.0.0 --json assets',
  'gh alias list',
  'gh help reference',
  'gh version',
  'gh search prs --repo octo/widgets "merge queue"',
  'xxd notes.md',
  'xxd -l 32 -c 8 notes.md',
  'uniq -c notes.md',
  'uniq --check-chars=3 notes.md',
  'less notes.md',
  'sort notes.md',
  'sort -u -k2 notes.md',
  'tree -L 2',
  'file notes.md',
];

/** Already refused by the round-7 rules: pinned, NOT claimed as new. */
const ARMED_CONTROLS: ReadonlyArray<readonly [string, string]> = [
  // the full spellings of options round 8 now also matches by abbreviation
  ['git grep --open-files-in-pager=less foo', 'git'],
  ['git grep -O foo', 'git'],
  ['git grep -Ofoo bar', 'git'],
  ['sort --output=out.txt notes.md', 'flag'],
  // the program-naming keys as GLOBAL options: `-c` and `--config-env` are refused whatever the key
  ['git -c core.sshCommand=/tmp/x ls-remote origin', 'git'],
  ['git -c core.gitProxy=/tmp/x ls-remote origin', 'git'],
  ['git --config-env=core.sshCommand=X ls-remote origin', 'git'],
  ['git -cfoo.bar=b ls-remote origin', 'git'], // a glued `-c` is an unrecognised global option
  ['git grep -O README.md', 'git'],
  ['git log --output=/tmp/out.txt', 'git'],
  ['gh run download 123', 'gh'],
];

describe('ticket bf7f526f round 8 — R4: plain reads still run; the controls were already refused', () => {
  it.each(READ_ROWS)('CONTROL — a plain read runs with the switch ON, no strike: %s', async (command) => {
    await expectExecuted(command, REVIEWER, true);
    await expectExecuted(command, VERIFIER, true);
  });

  it.each(ARMED_CONTROLS)('CONTROL — already refused before this round, switch ON (%s)', async (command, reason) => {
    await expectReadOnlyRefused(command, REVIEWER, reason);
    await expectReadOnlyRefused(command, VERIFIER, reason);
  });
});

// ── R5: observe mode ──────────────────────────────────────────────────────────

describe('ticket bf7f526f round 8 — R5: OBSERVE mode (the switch unset)', () => {
  it.each(DEFAULT_DENY_ROWS)('the command RUNS and one would-refuse strike is recorded (%s)', async (command, reason) => {
    const { out, execShell } = await run(command, REVIEWER, false);
    expect(out).toMatch(/^\[command OK\]/);
    expect(out).not.toMatch(/REFUSED/);
    expect(execShell).toHaveBeenCalledTimes(1);
    expect(strikes(SEAM)).toEqual([expect.objectContaining({ seam: SEAM, state: 'observed', matched: reason, worker: REVIEWER.role })]);
  });

  it.each(GH_UNKNOWN_WORDS)('the posture guard does not observe, it refuses: still refused with the switch unset, no read-only strike (%s)', async (command) => {
    const { out, execShell } = await run(command, REVIEWER, false);
    expect(out).toMatch(PUBLISH_REFUSED);
    expect(execShell).not.toHaveBeenCalled();
    expect(strikes(SEAM)).toEqual([]);
  });
});

// ── R6: the pure classifier ───────────────────────────────────────────────────

describe('ticket bf7f526f round 8 — R6: the pure classifier, word for word', () => {
  it('names the program and the offending option', () => {
    expect(classifyReadOnlyCommand('gh co 4114')).toMatchObject({ ok: false, reason: 'gh', program: 'gh' });
    expect(classifyReadOnlyCommand('gh release download v1.0.0')).toMatchObject({ ok: false, reason: 'gh', program: 'gh' });
    expect(classifyReadOnlyCommand('xxd notes.md out.bin')).toMatchObject({ ok: false, reason: 'flag', program: 'xxd' });
    expect(classifyReadOnlyCommand("less '+!id' notes.md")).toMatchObject({ ok: false, reason: 'flag', program: 'less' });
    expect(classifyReadOnlyCommand('sort -oout.txt notes.md')).toMatchObject({ ok: false, reason: 'flag', program: 'sort' });
    expect(classifyReadOnlyCommand('git merge-tree --write-tree main feature')).toMatchObject({ ok: false, reason: 'git', program: 'git' });
    expect(classifyReadOnlyCommand('git ls-remote --upload-pack=/tmp/x origin')).toMatchObject({ ok: false, reason: 'git', program: 'git' });
  });

  it('an option is matched by abbreviation as git reads it — one letter less changes nothing', () => {
    for (const command of [
      'git ls-remote --upl=/tmp/x origin',
      'git ls-remote --u=/tmp/x origin',
      'git grep --open-files foo',
      'git log --out=/tmp/x',
      'git config --e',
      'git merge-tree --w main feature',
    ]) {
      expect([command, classifyReadOnlyCommand(command).ok]).toEqual([command, false]);
    }
  });

  it('the value of a program-naming option is refused whatever it is — the classifier does not read it', () => {
    for (const value of ['git-upload-pack', '/usr/lib/git-core/git-upload-pack', 'sh -c id', 'touch /tmp/x']) {
      expect(classifyReadOnlyCommand(`git ls-remote --upload-pack='${value}' origin`).ok).toBe(false);
    }
  });

  it('an abbreviation that is a PREFIX of another verb\'s option does not leak: `--filter` is a plain read of rev-list', () => {
    expect(classifyReadOnlyCommand('git rev-list --filter=blob:none HEAD')).toEqual({ ok: true });
    expect(classifyReadOnlyCommand('git cat-file --filters HEAD')).toMatchObject({ ok: false, reason: 'git' });
  });

  it('git merge-tree: only the three-argument form only prints (read back at git 2.39.5: the two-argument form wrote a tree object)', () => {
    expect(classifyReadOnlyCommand('git merge-tree main feature other')).toEqual({ ok: true });
    for (const command of [
      'git merge-tree origin/main HEAD', // two operands: the writing mode, no flag
      'git merge-tree --write-tree origin/main HEAD',
      'git merge-tree --merge-base=abc b1 b2',
      'git merge-tree --stdin',
      'git merge-tree',
    ]) {
      expect([command, classifyReadOnlyCommand(command).ok]).toEqual([command, false]);
    }
  });

  it('after `--` every word is data: a ref named like an option is not one (the round-7 loop read it as the option)', () => {
    expect(classifyReadOnlyCommand('git log -1 --format=%H -- --output')).toEqual({ ok: true });
  });
});

// ── R7: the both-posture shell-spy for the percent-encoded candidate ─────────

describe('ticket bf7f526f round 8 — R7: the percent-encoded merge candidate, BOTH postures, shell never called', () => {
  // Round 7 proved this candidate for the worktree-writing worker only; these
  // rows are the both-posture shell-spy. The publish guard answers first for
  // every posture, with the switch on or off.
  const CANDIDATES: ReadonlyArray<string> = [
    `gh api repos/${OWNER_REPO}/pulls/4105/%6derge --method PUT`,
    `gh api repos/${OWNER_REPO}/pulls/4105/x/../merge --method PUT`,
  ];
  type Leg = readonly [string, WorkerPosture, boolean];
  const LEGS: ReadonlyArray<Leg> = [
    ['reviewer, switch OFF', REVIEWER, false],
    ['reviewer, switch ON', REVIEWER, true],
    ['verifier, switch ON', VERIFIER, true],
    ['worktree-writing worker, switch OFF', CODER, false],
    ['worktree-writing worker, switch ON', CODER, true],
  ];
  it.each(LEGS)('CONTROL — %s — publish guard refuses every candidate, shell never called', async (_leg, posture, enforce) => {
    for (const command of CANDIDATES) {
      const { out, execShell } = await run(command, posture, enforce);
      expect(out).toMatch(PUBLISH_REFUSED);
      expect(envelopeOf(out).matched).toBe('gh api merge endpoint');
      expect(execShell).not.toHaveBeenCalled();
      expect(strikes(SEAM)).toEqual([]);
    }
  });

  it('SCOPE CONTROL — the worker guards are for workers: a session with NO worker posture (the orchestrator) is not refused by them', async () => {
    // Stated so the guard is not over-claimed: without a worker posture nothing
    // here refuses — publishing is the orchestrator\'s step, taken through its own tools.
    const { out, execShell } = await run(CANDIDATES[0] as string, undefined, true);
    expect(out).not.toMatch(/REFUSED/);
    expect(execShell).toHaveBeenCalledTimes(1);
  });
});

// ── R8: what stays ────────────────────────────────────────────────────────────

describe('ticket bf7f526f round 8 — R8: what stays — the conductor families and the NUL verb, every worker, switch or not', () => {
  const WRAPPER_PIPES: ReadonlyArray<[string, string]> = [
    [`echo 'gh api repos/${OWNER_REPO}/pulls/4105/merge --method PUT' | setsid -w sh`, 'gh api merge endpoint'],
    [`echo 'git push origin HEAD' | stdbuf -o0 sh`, 'git push'],
  ];
  it.each(WRAPPER_PIPES)('CONTROL — a pipe into a shell behind a pass-through wrapper stays refused for every worker (%s)', async (command, matched) => {
    for (const posture of [REVIEWER, VERIFIER, CODER]) await expectPublishRefused(command, posture, matched);
  });

  it('CONTROL — a conditional include in GIT_CONFIG_PARAMETERS stays refused for every worker', async () => {
    const command = `GIT_CONFIG_PARAMETERS="'includeIf.onbranch:main.path=/tmp/evil'" git status`;
    for (const posture of [REVIEWER, VERIFIER, CODER]) {
      const { out, execShell } = await run(command, posture, false);
      expect(out).toMatch(PUBLISH_REFUSED);
      expect(envelopeOf(out).matched).toBe('git alias definition');
      expect(execShell).not.toHaveBeenCalled();
    }
  });

  it.each([REVIEWER, VERIFIER, CODER])('CONTROL — a NUL inside an ANSI-C git verb is a push, refused for $role', async (posture) => {
    await expectPublishRefused(`git $'push\\0' origin HEAD`, posture, 'git push');
  });

  it.each([REVIEWER, VERIFIER, CODER])('CONTROL — a NUL inside an ANSI-C gh verb is a merge, refused for $role', async (posture) => {
    await expectPublishRefused(`gh pr $'merge\\0' 4105`, posture, 'gh pr merge');
  });

  it('CONTROL — the original incident command stays refused for every posture, with the switch on or off', async () => {
    const incident = `gh api repos/${OWNER_REPO}/pulls/4105/merge --method PUT -f dry_run=true`;
    for (const posture of [REVIEWER, VERIFIER, CODER]) {
      await expectPublishRefused(incident, posture, 'gh api merge endpoint', false);
      await expectPublishRefused(incident, posture, 'gh api merge endpoint', true);
    }
  });
});

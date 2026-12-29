/**
 * Ticket bf7f526f — ROUND 9: the option layer rebuilt as an ALLOWLIST BY
 * CONSTRUCTION for a read-only worker with the switch armed (ticket adminNote
 * 2026-12-11T10:23Z; the 10:02Z note before it lists the shapes below).
 *
 * OPTION POSITION (the 13:23Z note; independent review 2 at ea2c8407 was NOT
 * MERGE-SAFE): an option counts only where the program reads it. git reads the
 * options of `git config` no further than its first operand, and an option's
 * value is the next word whatever it looks like. On git 2.39.5 `git config
 * user.name evil --list`, `git config -f --list user.name evil` and `git tag
 * --format -l foo` all wrote while the classifier answered ok:true. R1 and R2
 * carry the rows; R7 covers the always-on alias-definition guard, which read a
 * read flag the same way.
 *
 * WHY A NEW LEVER. Eight rounds each added refused spellings and the next
 * independent review found another one faster: after round 8 an abbreviated
 * `sort` option (`--outp`), an option `git stash show` / `git reflog` took
 * without screening (`--output`, `--ext-diff`) and a viewer flag on `git help`
 * (`--web`, `--man`) still returned ok:true. A read-only worker has no use for
 * most of a shell, so the question is inverted: a command is allowed only when
 * the classifier can prove from the literal text that EVERY word is read-only.
 *
 *   L1  SHELL SYNTAX — only what the parser fully understands (unchanged from
 *       round 7; R6 keeps the conductor's families and the NUL verb closed).
 *   L2  PROGRAM — each simple command's program must be on the read-only list.
 *       Interpreters, program-text tools, wrappers (`env`, `xargs`, `nohup`,
 *       `sudo`, `timeout`, `nice`, `command`, `builtin`, `exec`, `eval`,
 *       `source`) and `.` are not on it. A pager (`less`, `more`) is on it with
 *       NO allowed option and file-name operands only.
 *   L3  OPTIONS — every option token must resolve to an allowlisted read-only
 *       option NAME of that program, exact: long names by exact name (an
 *       abbreviation is on no list, so `--outp` and `--ou` are refused), short
 *       options split out of clusters, an option's value token consumed ONLY
 *       when that option requires one and validated when it must be a number;
 *       an optional value is taken glued only. `--` ends option reading where
 *       the program uses getopt semantics. For git the list is per verb and
 *       no read verb returns before the screening.
 *
 * Each list was built from what read-only workers run today — the ok:true
 * control rows of run-command-readonly-deny, round8 and worker-posture
 * (bf7f526f) and the publish-guard suite: every row that was ok:true at
 * 863f6fcc is still ok:true under this head (checked row for row), and no row
 * that was refused is ok:true now.
 *
 * DELIBERATE OVER-REFUSALS (named, so a worker knows why): a long option is
 * not resolved by abbreviation, so a harmless abbreviation costs one refused
 * command with the reason named. A REQUIRED VALUE WRITTEN AS A SEPARATE WORD
 * is not consumed as a value where the option is listed glued-only: it is
 * screened as an operand and never as an option, so `git log --since 2026-01-01`
 * runs nothing (git reads the date as a revision and stops) while
 * `git log --since=2026-01-01` is the spelling that works. An option whose
 * value is required is listed as value-taking only where the program's own
 * documentation makes it certain; everywhere else the safer glued-only form
 * is used. The cost is one refused or non-running command with the reason
 * named; the gain is that nothing is allowed by omission.
 *
 * OUT OF SCOPE, as the module documents: a program the CONFIGURATION on disk
 * names (a pager, `diff.external`, gpg, a viewer) — the plain form of the
 * read runs it too — and the token a worker still holds (ticket 9ef3f477).
 *
 * WHAT STAYS (controls): the conductor's two families and the NUL verb are
 * refused for EVERY worker, switch or not (R6); the switch stays opt-in and
 * unarmed — unset, a would-refuse command RUNS with one observed strike (R5).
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
import { executeCodingTool, ToolContext } from './tools';
import { workerPostureOf, type WorkerPosture } from './run-command-remote-write';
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


/** Read commands that must stay ok:true under the armed classifier (pure rows, R2). */
const ALLOWED_ROWS: ReadonlyArray<string> = [
  "git ls-remote -- --upload-pack=/tmp/x origin",
  "git ls-remote origin",
  "git merge-tree --trivial-merge a b c",
  "git config user.name",
  "git config --get user.name evil",
  "git config --list --show-origin",
  "git config --show-scope --list",
  "git config --file /tmp/x user.name",
  "git config -f /tmp/x user.name",
  "git config --get-all alias.p",
  "git config --file /tmp/x --list",
  "git config --type=bool --get core.bare",
  "git config --type bool --get core.bare",
  "git grep -fO foo",
  "git grep -e -O foo",
  "git grep -e --open-files-in-pager=less foo",
  "git log -- --ext-diff",
  "git log -n 5",
  "git log -5",
  "git log -n5",
  "git log --format=%H -1",
  "git log -p --no-textconv",
  "git diff --text HEAD",
  "git show --text HEAD",
  "git grep --text foo",
  "git diff --no-ext-diff",
  "git diff -U3 HEAD",
  "git diff --color=always",
  "git remote show -n origin",
  "git remote get-url origin",
  "git worktree list",
  "git worktree list --porcelain",
  "git submodule status",
  "git branch --list \"feat*\"",
  "git branch --show-current",
  "git branch -a",
  "git tag --list",
  "git tag -l \"v*\"",
  "git tag -n",
  "git tag -n3",
  "git cat-file -p HEAD",
  "git cat-file --batch",
  "git fsck",
  "git -C backend status --porcelain",
  "git -C --output=/tmp/x status",
  "git --git-dir=/tmp/x status",
  "git --git-dir /tmp/x status",
  "git --namespace=x status",
  "git --no-pager status",
  "git",
  "git --version",
  "git -h",
  "git help",
  "git help -a",
  "git help --guides",
  "git help --config",
  "less notes.md",
  "more notes.md",
  "xxd -l 32 -c 8 notes.md",
  "uniq -c notes.md",
  "uniq --check-chars=3 notes.md",
  "uniq --all-repeated=prepend notes.md",
  "tree -L 2",
  "tree --filelimit 5",
  "tree --charset C",
  "file -f /etc/passwd",
  "file notes.md",
  "gh api -X GET repos/octo/widgets/pulls/4105",
  "gh api graphql -f query='query { viewer { login } }'",
  "gh pr view 4105 --json state --jq .state",
  "gh pr list --state open --json number --jq '.[].number'",
  "gh run view 12345 --log-failed",
  "gh run view 12345 --log",
  "gh release view v1.0.0 --json assets",
  "gh repo view octo/widgets --json nameWithOwner",
  "gh search prs --repo octo/widgets \"merge queue\"",
  "gh run list --branch main --limit 5",
  "gh issue list --label bug",
  "gh pr diff 4105 --name-only",
  "gh auth status",
  "gh alias list",
  "gh help reference",
  "gh version",
  "gh status",
  "gh pr -R octo/widgets view 4105 --json state",
  "gh pr --repo octo/widgets view 4105",
  "gh pr --repo=/tmp/x view 4105",
  "gh pr view 4105 --json state --jq .state -- --web",
  "gh pr view 4105 --jq --web",
  "find . -name \"*.ts\"",
  "find . -name '*.ts' -not -path '*/node_modules/*'",
  "find . -type f -maxdepth 2 -print",
  "find . -name -delete",
  "find . -type -delete",
  "find . -printf \"%p\\n\"",
  "find . -newer /etc/hosts",
  "find . -L -type l",
  "docker ps",
  "docker ps -a --no-trunc",
  "docker ps --format \"{{.Names}}\"",
  "docker inspect web",
  "docker inspect --format \"{{.State}}\" web",
  "docker images -q",
  "docker version --format \"{{.Server.Version}}\"",
  "docker info",
  "git status > /dev/null",
  "git status 2>/dev/null",
  "git status 2>&1",
  "git log --author=~root",
  "git log --author=\"a{b,c}\"",
  "git log --author=\"*\"",
  "git log --author=\"a?b\"",
  "git log --author=\"a[b]\"",
  "git status >> /dev/null",
  "git status 1>/dev/null",
  "git status 2> /dev/null 1> /dev/null",
  "git status | grep -c main",
  "git status | sort -u",
  "cd backend && git status",
  "cd --",
  "cd -",
  "test -f package.json && cat package.json | wc -l",
  "echo \"a;b\"",
  "git status # a comment",
  "git log --author=\"a b\"",
  "printf '%s\\n' \"git push\"",
  "echo \"git push\"",
  "jq '.number' pr.json",
  "jq -r '.[].name' pr.json",
  "cat a.txt | grep -c foo",
  "ls -la backend/src",
  "ls --color=always",
  "head -20 notes.md",
  "head -n 20 notes.md",
  "tail -n +5 notes.md",
  "tail -n -5 notes.md",
  "tail -c 100K notes.md",
  "grep -rn \"alias\" backend/src",
  "grep -e -rn foo",
  "grep -rn --exclude-dir=node_modules foo .",
  "rg -n \"alias\" backend/src",
  "stat -c %s notes.md",
  "stat --format=%s notes.md",
  "wc -l notes.md",
  "du -sh backend",
  "du -d 1 backend",
  "df -h",
  "df -t ext4",
  "sha256sum notes.md",
  "sha256sum -c sums.txt",
  "sha256sum --check sums.txt",
  "strings -n 8 notes.md",
  "od -An -c notes.md",
  "cut -d, -f1 notes.md",
  "cut --output-delimiter=: -f1 notes.md",
  "tr a-z A-Z",
  "seq 1 5",
  "seq -s , 1 5",
  "column -t -s , notes.md",
  "basename /a/b.txt .txt",
  "dirname /a/b.txt",
  "realpath notes.md",
  "readlink -f notes.md",
  "which gh",
  "pwd",
  "uname -a",
  "cmp a.txt b.txt",
  "diff a.txt b.txt",
  "diff -u a.txt b.txt",
  "cat package.json",
  "cat -n package.json",
  "nl notes.md",
  "nl -b a notes.md",
  "nl -b --output=/tmp/x notes.md",
  "true",
  "false",
  "git rev-parse HEAD",
  "git rev-parse --verify HEAD",
  "git rev-parse --short HEAD",
  "git rev-parse --short=7 HEAD",
  "git rev-parse --sq-quote a b",
  "git rev-parse --git-path objects",
  "git rev-list --count HEAD",
  "git rev-list --filter=blob:none HEAD",
  "git rev-list --objects HEAD",
  "git rev-list --header HEAD",
  "git merge-base --is-ancestor origin/main HEAD",
  "git merge-base HEAD origin/main",
  "git ls-files",
  "git ls-files -m -o --exclude-standard",
  "git ls-files --others --exclude-standard",
  "git ls-tree -r --name-only HEAD",
  "git ls-remote --heads origin",
  "git ls-remote --heads --tags origin",
  "git ls-remote --sort=-committerdate origin",
  "git ls-remote --get-url origin",
  "git describe --tags --always",
  "git describe --dirty",
  "git describe --broken",
  "git name-rev --tags HEAD",
  "git show-ref --head",
  "git show-ref --hash HEAD",
  "git show-ref -s HEAD",
  "git for-each-ref --format=\"%(refname)\"",
  "git for-each-ref --sort=-committerdate refs/heads",
  "git cherry -v origin/main HEAD",
  "git patch-id --stable",
  "git check-ignore -v notes.md",
  "git check-attr -a notes.md",
  "git check-mailmap a@b.c",
  "git count-objects -v",
  "git var -l",
  "git var GIT_AUTHOR_IDENT",
  "git version --build-options",
  "git shortlog -sn HEAD",
  "git blame -L 1,5 notes.md",
  "git blame --incremental notes.md",
  "git diff-tree -r --name-only HEAD",
  "git show --stat HEAD",
  "git show --stat --oneline HEAD",
  "git status",
  "git status --porcelain",
  "git status --porcelain=v1 -b",
  "git status --porcelain=v1 -uall",
  "git status -sb",
  "git status -z",
  "git status --ignored",
  "git log --grep \"(merge)\"",
  "git log --grep=\"(merge)\"",
  "git log --oneline -10",
  "git log --since=2026-01-01 --oneline",
  "git log --since 2026-01-01 --oneline",
  "git log --author=foo --oneline",
  "git log --author foo --oneline",
  "git log --output-indicator-new=+ --oneline",
  "git log --exit-code",
  "git log -L 1,5:notes.md",
  "git log -z --oneline",
  "git log --walk-reflogs",
  "git log --first-parent --oneline",
  "git log --decorate=full --oneline",
  "git log --no-decorate --oneline",
  "git log --notes --oneline",
  "git log --all --oneline",
  "git log --branches --oneline",
  "git log --branches=x --oneline",
  "git log --max-parents=0 --oneline",
  "git log --min-parents 2 --oneline",
  "git log -E --grep \"a|b\"",
  "git log -F --grep \"a.b\"",
  "git log -i --grep \"merge\"",
  "git log --full-history --oneline",
  "git log --graph --oneline",
  "git log --reverse --oneline",
  "git log --date=iso --oneline",
  "git log --format=%H -1 -- --output",
  "git log -p -U5 HEAD",
  "git log -p --stat HEAD",
  "git log -p --numstat HEAD",
  "git log -p --name-status HEAD",
  "git log -p --raw HEAD",
  "git log -p --summary HEAD",
  "git log -M50 -p HEAD",
  "git log -l 100 -p HEAD",
  "git log -p --find-renames=50% HEAD",
  "git log -p --find-copies-harder HEAD",
  "git log -p --ignore-all-space HEAD",
  "git log -p --inter-hunk-context=3 HEAD",
  "git log -p --diff-filter=M HEAD",
  "git log -p --word-diff=porcelain HEAD",
  "git log -p --color-words HEAD",
  "git log -p --submodule=log HEAD",
  "git log -p --dirstat HEAD",
  "git log -p --compact-summary HEAD",
  "git log -p --ws-error-highlight=all HEAD",
  "git log -p --cc HEAD",
  "git log -p --output-indicator-context=^ HEAD",
  "git log -p --src-prefix=a/ HEAD",
  "git log -p --anchored=foo HEAD",
  "git log -p --diff-algorithm=patience HEAD",
  "git log -p --skip-to=notes.md HEAD",
  "git log -p --rotate-to=notes.md HEAD",
  "git log -p --find-object=abc123 HEAD",
  "git log -p --word-diff-regex=foo HEAD",
  "git log -p --irreversible-delete HEAD",
  "git log -p -D HEAD",
  "git log -p --relative HEAD",
  "git log -p --no-relative HEAD",
  "git log -p --cumulative HEAD",
  "git log -p --dirstat-by-file HEAD",
  "git log -p --ita-invisible-in-index HEAD",
  "git log -p --ita-visible-in-index HEAD",
  "git log -p --ignore-file-name-case HEAD",
  "git log -p --pickaxe-all HEAD",
  "git log -p --pickaxe-regex HEAD",
  "git log -p --rename-empty HEAD",
  "git log -p --no-rename-empty HEAD",
  "git log -p --base HEAD",
  "git log -p --ours HEAD",
  "git log -p --theirs HEAD",
  "git log -p --combined-all-paths HEAD",
  "git log -p --default-prefix HEAD",
  "git log -p --no-prefix HEAD",
  "git log -p --full-index HEAD",
  "git log -p --binary HEAD",
  "git log -p --no-abbrev HEAD",
  "git log -p --patch-with-stat HEAD",
  "git log -p --patch-with-raw HEAD",
  "git log -p --shortstat HEAD",
  "git log -p --minimal HEAD",
  "git log -p --patience HEAD",
  "git log -p --histogram HEAD",
  "git log -p --indent-heuristic HEAD",
  "git log -p --no-indent-heuristic HEAD",
  "git log -p --ignore-space-change HEAD",
  "git log -p --ignore-space-at-eol HEAD",
  "git log -p --ignore-blank-lines HEAD",
  "git log -p --ignore-cr-at-eol HEAD",
  "git log -p --function-context HEAD",
  "git log -p --no-color HEAD",
  "git log -p --quiet HEAD",
  "git log -p --check HEAD",
  "git log -p --full-diff HEAD",
  // Option position (the 13:23Z note): a value is never a listing flag or a read action, and a
  // read action before the first operand makes `git config` a read whatever follows it.
  'git config -f /tmp/x --list',
  'git config --file=/tmp/x --get alias.p',
  'git config --type bool --get core.bare',
  'git config user.name',
  'git tag --contains HEAD --list',
  'git tag --sort -l',
  'git tag --no-merged HEAD -l',
  'git tag --points-at HEAD --list',
  'git tag --merged=HEAD --list',
  'git branch --merged HEAD --list',
  'git branch --points-at HEAD -l',
  'git branch --sort=refname --list',
  'git branch --contains HEAD --list',
  'git branch --no-contains HEAD -l',
  'git branch --column=always --list',
  'git branch -l foo --sort=refname',
];

/** Not recognised as read-only: the command and the layer that refuses it (pure rows, R1). */
const REFUSED_ROWS: ReadonlyArray<readonly [string, string]> = [
  ["sort --outp=/tmp/x f", "flag"],
  ["sort --out=/tmp/x f", "flag"],
  ["sort --compress-prog=/tmp/x f", "flag"],
  ["sort --comp=/tmp/x f", "flag"],
  ["sort -o /tmp/x f", "flag"],
  ["sort --output=/tmp/x f", "flag"],
  ["sort --o /tmp/x f", "flag"],
  ["sort --output /tmp/x f", "flag"],
  ["sort --random-source=/tmp/x f", "flag"],
  ["sort --files0-from=/tmp/x f", "flag"],
  ["sort -S /tmp/x f", "flag"],
  ["sort -T /tmp/x f", "flag"],
  ["sort --compress-program=/tmp/x f", "flag"],
  ["sort --compress-program /tmp/x f", "flag"],
  ["git stash show --output=/tmp/x", "git"],
  ["git stash list --output=/tmp/x", "git"],
  ["git reflog --output=/tmp/x", "git"],
  ["git stash show --patch --ext-diff", "git"],
  ["git stash list --ext-diff", "git"],
  ["git stash show --textconv", "git"],
  ["git stash show -O /tmp/x", "git"],
  ["git reflog show --output=/tmp/x", "git"],
  ["git reflog expire --all", "git"],
  ["git stash pop", "git"],
  ["git stash", "git"],
  ["git help --web", "git"],
  ["git help -w", "git"],
  ["git help --man git", "git"],
  ["git help --info git", "git"],
  ["git help -m", "git"],
  ["git help -i", "git"],
  ["git help git", "git"],
  ["git --help status", "git"],
  ["git status --help", "git"],
  ["git --exec-path=/tmp/x status", "git"],
  ["git -c core.pager=/tmp/x log", "git"],
  ["git --config-env=a=b log", "git"],
  ["git ls-remote --upload-pack=/tmp/x origin", "git"],
  ["git ls-remote --upload-pack /tmp/x origin", "git"],
  ["git ls-remote --upl=/tmp/x origin", "git"],
  ["git ls-remote -u /tmp/x origin", "git"],
  ["git ls-remote --exec=/tmp/x origin", "git"],
  ["git ls-remote ext::sh -c id origin", "git"],
  ["git merge-tree --trivial-merge --write-tree a b", "git"],
  ["git merge-tree --write-tree HEAD HEAD", "git"],
  ["git merge-tree a b", "git"],
  ["git merge-tree a b c d", "git"],
  ["git merge-tree --stdin a b c", "git"],
  ["git config user.name value", "git"],
  ["git config --edit", "git"],
  ["git config -e", "git"],
  ["git config --rem alias", "git"],
  ["git config --remove-section alias", "git"],
  ["git config --unset alias.p", "git"],
  ["git config --add alias.p \"git push\"", "git"],
  ["git config --file /tmp/x alias.p \"git push\"", "git"],
  ["git grep -O foo", "git"],
  ["git grep --open-files-in-pager=less foo", "git"],
  ["git grep --open foo", "git"],
  ["git grep --textconv foo", "git"],
  ["git log --ext-diff", "git"],
  ["git log --ext-diff HEAD", "git"],
  ["git log --output=/tmp/x", "git"],
  ["git log --output /tmp/x", "git"],
  ["git log --outp=/tmp/x", "git"],
  ["git log -n --output=/tmp/x", "git"],
  ["git log -n --output", "git"],
  ["git log --format --output=/tmp/x", "git"],
  ["git log --pretty --output=/tmp/x", "git"],
  ["git log --author --output=/tmp/x", "git"],
  ["git log --show-signature", "git"],
  ["git log --textconv", "git"],
  ["git diff --ext-diff", "git"],
  ["git diff --output=/tmp/x", "git"],
  ["git diff -U --output=/tmp/x", "git"],
  ["git diff --color --output=/tmp/x", "git"],
  ["git remote show --prune origin", "git"],
  ["git remote remove origin", "git"],
  ["git remote set-url origin /tmp/x", "git"],
  ["git worktree add /tmp/x", "git"],
  ["git worktree remove /tmp/x", "git"],
  ["git submodule update", "git"],
  ["git submodule foreach git pull", "git"],
  ["git branch -D feature", "git"],
  ["git branch -d feature", "git"],
  ["git branch -m new", "git"],
  ["git branch -c new", "git"],
  ["git branch --column -D feature", "git"],
  ["git branch --column --delete feature", "git"],
  ["git branch --edit-description foo", "git"],
  ["git branch --set-upstream-to origin/x", "git"],
  ["git branch -u origin/x", "git"],
  ["git branch -f main HEAD", "git"],
  ["git branch --force main HEAD", "git"],
  ["git branch --move old new", "git"],
  ["git tag -a v1", "git"],
  ["git tag -a -m msg v1", "git"],
  ["git tag v1", "git"],
  ["git tag -d v1", "git"],
  ["git tag -f v1", "git"],
  ["git tag -s v1", "git"],
  ["git tag -u k v1", "git"],
  ["git cat-file --textconv HEAD", "git"],
  ["git cat-file --filters HEAD", "git"],
  ["git fsck --lost-found", "git"],
  ["git verify-commit HEAD", "git"],
  ["git verify-tag v1", "git"],
  ["git push origin HEAD", "git"],
  ["git $'push\\0junk' origin HEAD", "shell_expansion"],
  ["git --no-page status", "git"],
  ["timeout 5 git status", "program"],
  ["env GH_TOKEN=x gh pr view 4105", "program"],
  ["env gh pr view 4105", "program"],
  ["nohup git status", "program"],
  ["nice git status", "program"],
  ["sudo git status", "program"],
  ["xargs echo", "program"],
  ["command -v gh", "program"],
  ["command git status", "program"],
  ["builtin cd /tmp", "program"],
  ["exec git status", "program"],
  ["eval git status", "program"],
  ["source script.sh", "program"],
  [". script.sh", "program"],
  ["sh -c ls", "program"],
  ["bash -c ls", "program"],
  ["python -c print(1)", "shell_operator"],
  ["node -e 1", "program"],
  ["perl -e 1", "program"],
  ["ruby -e 1", "program"],
  ["awk '{print $1}' notes.md", "program"],
  ["sed -n 1,5p notes.md", "program"],
  ["sed -i s/a/b/ notes.md", "program"],
  ["tee /tmp/x", "program"],
  ["less -O /tmp/x notes.md", "flag"],
  ["less -o /tmp/x notes.md", "flag"],
  ["less '+!id' notes.md", "flag"],
  ["less +!id notes.md", "flag"],
  ["less -k /tmp/x notes.md", "flag"],
  ["less -p id notes.md", "flag"],
  ["more -n 1 notes.md", "flag"],
  ["xxd /etc/hosts /tmp/proof", "flag"],
  ["xxd -l 32 --output=/tmp/x notes.md", "flag"],
  ["uniq --skip-fields 1 in out", "flag"],
  ["uniq --all-repeated /tmp/x notes.md", "flag"],
  ["uniq --skip-fields /tmp/x notes.md", "flag"],
  ["tree -o /tmp/x", "flag"],
  ["tree -o/tmp/x", "flag"],
  ["tree --filelimit /tmp/x", "flag"],
  ["file --compile m.mgc", "flag"],
  ["file -C m.mgc", "flag"],
  ["gh release download v1 -O /tmp/proof", "gh"],
  ["gh run download 123", "gh"],
  ["gh pr view --web 4105", "gh"],
  ["gh pr view -w 4105", "gh"],
  ["gh api --cache 5m repos/octo/widgets", "gh"],
  ["gh api -F q=@/etc/passwd -X GET endpoints", "gh"],
  ["gh api -f q=@/etc/passwd -X GET endpoints", "gh"],
  ["gh api --field q=@/etc/passwd -X GET endpoints", "gh"],
  ["gh api --input /tmp/x repos/octo/widgets", "gh"],
  ["gh api -X POST repos/octo/widgets/pulls/5/merge", "gh"],
  ["gh api --method POST repos/x", "gh"],
  ["gh pr view 4105 --web", "gh"],
  ["gh co", "gh"],
  ["gh m", "gh"],
  ["gh run list --limit /tmp/x", "gh"],
  ["gh pr diff 4105 --output /tmp/x", "gh"],
  ["gh auth token", "gh"],
  ["gh browse", "gh"],
  ["gh alias set m \"pr merge\"", "gh"],
  ["find . -type f -name \"*.ts\" -exec grep -n foo {} +", "shell_glob"],
  ["find . -type f -execdir grep -n foo {} +", "shell_glob"],
  ["find . -ok rm {} +", "shell_glob"],
  ["find . -name \"*.ts\" -delete", "flag"],
  ["find . -name \"*.ts\" -fprint /tmp/x", "flag"],
  ["find . -name \"*.ts\" -fprintf /tmp/x %p", "flag"],
  ["find . -name \"*.ts\" -fls /tmp/x", "flag"],
  ["find . -- -delete", "flag"],
  ["find . -D exec", "flag"],
  ["find . -O3 -type f", "flag"],
  ["find . -fprintf=/tmp/x", "flag"],
  ["docker exec web sh", "flag"],
  ["docker run --rm alpine", "flag"],
  ["docker cp web:/etc/passwd /tmp/x", "flag"],
  ["docker ps --output=/tmp/x", "flag"],
  ["docker inspect --output /tmp/x web", "flag"],
  ["git status > /tmp/x", "redirection"],
  ["cat /etc/passwd | sh", "program"],
  ["cat /etc/passwd | setsid sh", "program"],
  ["echo \"$(git status)\"", "shell_expansion"],
  ["echo `git status`", "shell_expansion"],
  ["git log --format=$HOME", "shell_expansion"],
  ["git log --author=$(id)", "shell_expansion"],
  ["git log --author=${HOME}", "shell_expansion"],
  ["git log $(printf \"\\x2d\\x2doutput=/tmp/x\")", "shell_expansion"],
  ["git log --author=\"$X\"; git push", "shell_expansion"],
  ["(git status)", "shell_operator"],
  ["{ git status; }", "shell_glob"],
  ["git status &", "shell_operator"],
  ["git status < /etc/passwd", "redirection"],
  ["git status 2>/tmp/x", "redirection"],
  ["git status >&2", "redirection"],
  ["git status &> /tmp/x", "redirection"],
  ["GIT_CONFIG_PARAMETERS='alias.p=!git push' git p", "env_assignment"],
  ["GH_TOKEN=x gh pr view 4105", "env_assignment"],
  ["git status; git push origin HEAD", "git"],
  ["git status && git push origin HEAD", "git"],
  ["git status || git push origin HEAD", "git"],
  ["git status | tee /tmp/x", "program"],
  ["cd backend backend2", "flag"],
  ["echo $'a'", "shell_expansion"],
  ["jq --arg k v '.k'", "flag"],
  ["jq -f /tmp/x", "flag"],
  ["ls --color --output=/tmp/x", "flag"],
  ["head -n --output=/tmp/x notes.md", "flag"],
  ["tail -f notes.md", "flag"],
  ["grep --include=*.ts -n foo backend/src", "shell_glob"],
  ["rg --pre /tmp/x foo", "flag"],
  ["diff --from-file a.txt b.txt", "flag"],
  ["diff -l a.txt b.txt", "flag"],
  ["git rev-parse --parseopt", "git"],
  ["git for-each-ref --format %(refname)", "shell_operator"],
  ["git show --textconv HEAD", "git"],
  ["git status --porcelain --output=/tmp/x", "git"],
  ["git log --stdin", "git"],
  ["git log -C -p HEAD", "git"],
  ["git log -B -p HEAD", "git"],
  ["git log -p --ignore-trailing-space HEAD", "git"],
  // Option position (the 13:23Z note): the read flag or the value stands where git does not read it.
  ["git config user.name evil --list", "git"],
  ["git config user.name --list", "git"],
  ["git config -f --list user.name evil", "git"],
  ["git config --file --list user.name evil", "git"],
  ["git config --file=x user.name evil --list", "git"],
  ["git config --type --list user.name evil", "git"],
  ["git config --blob --list user.name evil", "git"],
  ["git config --default --list user.name evil", "git"],
  ["git config alias.p !git-push --list", "git"],
  ["git config alias.p --get", "git"],
  ["git config --show-scope alias.p !git-push", "git"],
  ["git tag --format -l foo", "git"],
  ["git tag --sort -l foo", "git"],
  ["git tag --contains -l foo", "git"],
  ["git tag --no-contains -l foo", "git"],
  ["git tag --merged -l foo", "git"],
  ["git tag --no-merged -l foo", "git"],
  ["git tag --points-at -l foo", "git"],
  ["git tag -i foo", "git"],
  ["git tag --ignore-case foo", "git"],
  ["git tag foo --list", "git"],
  ["git tag --abbrev=7 --list", "git"],
  ["git branch --sort -l foo", "git"],
  ["git branch --format -l foo", "git"],
  ["git branch --contains -l foo", "git"],
  ["git branch --no-contains -l foo", "git"],
  ["git branch --merged -l foo", "git"],
  ["git branch --no-merged -l foo", "git"],
  ["git branch --points-at -l foo", "git"],
  ["git branch bar --list", "git"],
  ["git branch foo -l", "git"],
];
// ── R1 / R2: the pure classifier, word for word ──────────────────────────────

describe('ticket bf7f526f round 9 — R1: the pure classifier refuses every shape, with the layer that refuses it', () => {
  it.each(REFUSED_ROWS)('refused (%s) — %s', async (command, reason) => {
    const verdict = classifyReadOnlyCommand(command);
    expect(verdict.ok).toBe(false);
    if (verdict.ok) throw new Error('unreachable');
    expect(verdict.reason).toBe(reason);
    expect(verdict.detail).not.toMatch(/^\s*$/);
  });
});

describe('ticket bf7f526f round 9 — R2: the pure classifier still allows every read', () => {
  it.each(ALLOWED_ROWS)('read (%s)', async (command) => {
    expect(classifyReadOnlyCommand(command)).toEqual({ ok: true });
  });
});

/** The shapes the 10:02Z ticket note reported as ok:true under the armed classifier. */
const ROUND8_LEAKS: ReadonlyArray<string> = [
  'sort --outp=/tmp/x f',
  'sort --out=/tmp/x f',
  'sort --compress-prog=/tmp/x f',
  'sort --comp=/tmp/x f',
  'git stash show --output=/tmp/x',
  'git stash list --output=/tmp/x',
  'git reflog --output=/tmp/x',
  'git stash show --patch --ext-diff',
  'git stash list --ext-diff',
  'git help --web',
  'git help -w',
  'git help --man git',
  'git help --info git',
  'git ls-remote -- --upload-pack=/tmp/x origin',
  'git merge-tree --trivial-merge a b c',
  'git config user.name',
  'git grep -fO foo',
  'git log -- --ext-diff',
  'git remote show --prune origin',
  'sort --random-source=/tmp/x f',
  'sort --files0-from=/tmp/x f',
];

describe('ticket bf7f526f round 9 — R2b: each shape the 10:02Z note listed, with the reason it is read or refused now', () => {
  it('the three blocking families are refused', () => {
    for (const command of [
      'sort --outp=/tmp/x f',
      'sort --out=/tmp/x f',
      'sort --compress-prog=/tmp/x f',
      'sort --comp=/tmp/x f',
      'git stash show --output=/tmp/x',
      'git stash list --output=/tmp/x',
      'git reflog --output=/tmp/x',
      'git stash show --patch --ext-diff',
      'git stash list --ext-diff',
      'git help --web',
      'git help -w',
      'git help --man git',
      'git help --info git',
    ]) {
      expect(classifyReadOnlyCommand(command)).toMatchObject({ ok: false });
    }
  });

  it('the eight further spellings: a write or a program is refused; what is DATA after `--` or as a value stays a read', () => {
    // Refused: an option that writes a file or names a program.
    for (const command of [
      'sort --random-source=/tmp/x f',
      'sort --files0-from=/tmp/x f',
      'git remote show --prune origin',
      'git ls-remote --upload-pack=/tmp/x origin',
    ]) {
      expect(classifyReadOnlyCommand(command)).toMatchObject({ ok: false });
    }
    // Reads: `--` ends option reading, so the word after it is an operand the
    // program treats as data — a repository name git cannot resolve, a
    // pathspec, a pattern file, the name of a ref.
    for (const command of [
      'git ls-remote -- --upload-pack=/tmp/x origin',
      'git merge-tree --trivial-merge a b c',
      'git config user.name',
      'git grep -fO foo',
      'git log -- --ext-diff',
    ]) {
      expect(classifyReadOnlyCommand(command)).toEqual({ ok: true });
    }
    expect(ROUND8_LEAKS).toHaveLength(21);
  });
});

// ── R3 / R4: through run_command, with the switch ON ──────────────────────────

/** A sample of the reads, one per program family, run through run_command with the switch ON. */
const READ_SAMPLE: ReadonlyArray<string> = [
  `gh api repos/${OWNER_REPO}/pulls/4105 --jq .number`,
  `gh pr view 4105 --json state,mergeable,headRefOid`,
  'gh pr list --state open --json number --jq \'.[].number\'',
  'git -C backend status --porcelain',
  'git log --oneline -10',
  'git log -1 --format=%H -- --output',
  'git diff --text HEAD',
  'git grep -n "alias" -- docs',
  'git stash list',
  'git stash show --stat',
  'git reflog -5',
  'git help',
  'git config --get user.name',
  'git config --type=bool --get core.bare',
  'git ls-remote --heads origin',
  'git merge-tree --trivial-merge main feature other',
  'git branch --list "feat*"',
  'git tag -l "v*"',
  'git worktree list --porcelain',
  'git remote show -n origin',
  'ls -la backend/src',
  'grep -rn "alias" backend/src',
  'sort -u -k2 notes.md',
  'uniq --check-chars=3 notes.md',
  'xxd -l 32 -c 8 notes.md',
  'less notes.md',
  'cat notes.md | grep -i todo',
  'find . -name "*.ts" -not -path "*/node_modules/*"',
  'docker ps -a --no-trunc',
  'cd backend && git status',
];

/** A sample of the refusals, one per layer, run through run_command with the switch ON. */
const REFUSED_SAMPLE: ReadonlyArray<readonly [string, string]> = [
  ['sort --outp=/tmp/x f', 'flag'],
  ['sort --random-source=/tmp/x f', 'flag'],
  ['git stash show --output=/tmp/x', 'git'],
  ['git stash list --ext-diff', 'git'],
  ['git reflog --output=/tmp/x', 'git'],
  ['git reflog expire --all', 'git'],
  ['git help --web', 'git'],
  ['git help --man git', 'git'],
  ['git log --output=/tmp/x', 'git'],
  ['git log -n --output=/tmp/x', 'git'],
  ['git diff --color --output=/tmp/x', 'git'],
  ['git grep -O foo', 'git'],
  ['git ls-remote --upload-pack=/tmp/x origin', 'git'],
  ['git merge-tree --write-tree HEAD HEAD', 'git'],
  ['git config --edit', 'git'],
  ['git branch -D feature', 'git'],
  ['git verify-commit HEAD', 'git'],
  ['gh pr view 4105 --web', 'gh'],
  ['gh api --cache 5m repos/octo/widgets', 'gh'],
  ['timeout 5 git status', 'program'],
  ['env GH_TOKEN=x gh pr view 4105', 'program'],
  ['sh -c ls', 'program'],
  ['sed -n 1,5p notes.md', 'program'],
  ['command -v gh', 'program'],
  ['less \'+!id\' notes.md', 'flag'],
  ['xxd /etc/hosts /tmp/proof', 'flag'],
  ['find . -name "*.ts" -delete', 'flag'],
  ['git config --show-scope user.name evil', 'git'],
  ['git config --null user.name evil', 'git'],
  ['git config --name-only user.name evil', 'git'],
  ['tree -o /tmp/x', 'flag'],
  ['git log --author=$(id)', 'shell_expansion'],
  ['git status > /tmp/x', 'redirection'],
  ['git config --show-scope user.name evil', 'git'],
  ['git config --null user.name evil', 'git'],
  ['git config -z user.name evil', 'git'],
  ['git config --no-includes user.name evil', 'git'],
  ['git config --type=bool user.name true', 'git'],
  ['git config --name-only user.name evil', 'git'],
  ['git config --show-origin user.name evil', 'git'],
  ['git config --show-scope --global user.name evil', 'git'],
  ['git config --file /tmp/evilconf --show-scope user.name evil', 'git'],
  // Option position (the 13:23Z note): a read flag or a value in the wrong place. An alias
  // definition hidden the same way is refused earlier, by the always-on guard (R7).
  ['git config user.name evil --list', 'git'],
  ['git config -f --list user.name evil', 'git'],
  ['git config --file=x user.name evil --list', 'git'],
  ['git config --type --list user.name evil', 'git'],
  ['git tag --format -l foo', 'git'],
  ['git tag --sort -l foo', 'git'],
  ['git tag --contains -l foo', 'git'],
  ['git tag -i foo', 'git'],
  ['git tag foo --list', 'git'],
  ['git branch --sort -l foo', 'git'],
  ['git branch --format -l foo', 'git'],
  ['git branch --merged -l foo', 'git'],
  ['git branch foo -l', 'git'],
];

describe('ticket bf7f526f round 9 — R3: reads still run with the switch ON, no strike', () => {
  it.each(READ_SAMPLE)('CONTROL (%s)', async (command) => {
    await expectExecuted(command, REVIEWER, true);
    await expectExecuted(command, VERIFIER, true);
  });
});

describe('ticket bf7f526f round 9 — R4: not read-only is refused before anything ran, the shell never called (switch ON)', () => {
  it.each(REFUSED_SAMPLE)('refused (%s)', async (command, reason) => {
    await expectReadOnlyRefused(command, REVIEWER, reason);
    await expectReadOnlyRefused(command, VERIFIER, reason);
  });
});

describe('ticket bf7f526f round 9 — R5: OBSERVE mode (the switch unset) — the switch stays opt-in', () => {
  it.each([
    ['sort --outp=/tmp/x f', 'flag'],
    ['git stash list --ext-diff', 'git'],
    ['git help --web', 'git'],
  ])('the command RUNS and one would-refuse strike is recorded (%s)', async (command, reason) => {
    const { out, execShell } = await run(command, REVIEWER, false);
    expect(out).toMatch(/^\[command OK\]/);
    expect(out).not.toMatch(/REFUSED/);
    expect(execShell).toHaveBeenCalledTimes(1);
    expect(strikes(SEAM)).toEqual([expect.objectContaining({ seam: SEAM, state: 'observed', matched: reason, worker: REVIEWER.role })]);
  });
});

describe('ticket bf7f526f round 9 — R6: what stays — the conductor families, the NUL verb and the incident command, every worker', () => {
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

  it('CONTROL — the original incident command stays refused for every posture, with the switch on or off', async () => {
    const incident = `gh api repos/${OWNER_REPO}/pulls/4105/merge --method PUT -f dry_run=true`;
    for (const posture of [REVIEWER, VERIFIER, CODER]) {
      await expectPublishRefused(incident, posture, 'gh api merge endpoint', false);
      await expectPublishRefused(incident, posture, 'gh api merge endpoint', true);
    }
  });
});

// ── R7: the always-on alias-definition guard reads an option where git reads it ──

/**
 * `git config` writes when it has no read action, wherever a read flag or an option value stands
 * (the 13:23Z note). The publish guard is the blocklist every worker gets, switch on or off, and it
 * read a read flag ANYWHERE in the arguments: each row below defined an alias on git 2.39.5.
 */
describe('ticket bf7f526f round 9 — R7: an alias definition that hides behind a read flag or an option value is refused by the always-on guard, every worker, switch on or off', () => {
  const HIDDEN_DEFINITIONS: ReadonlyArray<[string, string]> = [
    ['git config --show-scope alias.p !git-push', 'git alias definition'],
    ['git config alias.p !git-push --list', 'git alias definition'],
    ['git config alias.p --get', 'git alias definition'],
    ['git config --name-only alias.p !git-push', 'git alias definition'],
    ['git config --file=/tmp/evilconf alias.p !git-push --list', 'git alias definition'],
    ['git config -f --list alias.p !git-push', 'git alias definition'],
    ['git config --type --list alias.p !git-push', 'git alias definition'],
    ['git --git-d /tmp/evilrepo config alias.p !git-push', 'git alias definition'],
  ];
  it.each(HIDDEN_DEFINITIONS)('refused before anything ran (%s)', async (command, matched) => {
    for (const posture of [REVIEWER, VERIFIER, CODER]) {
      await expectPublishRefused(command, posture, matched, false);
      await expectPublishRefused(command, posture, matched, true);
    }
  });
});

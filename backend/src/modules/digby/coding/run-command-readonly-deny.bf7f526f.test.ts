/**
 * Ticket bf7f526f — ROUND 7: DEFAULT-DENY for a read-only worker, and the two
 * conductor families closed at the classifier.
 *
 * WHAT HAPPENED BEFORE THIS ROUND. Six rounds each closed specific command-text
 * shapes, and the next review found a new spelling. The conductor's verdict at
 * `ee327f0f` (review audit) was NOT MERGE-SAFE on two families:
 *
 *   1. a pipe into a shell behind a PASS-THROUGH WRAPPER — `printf '%s' 'gh pr merge 4105'
 *      | setsid sh`, `cat /tmp/payload.sh | stdbuf -o0 sh` — the receiver check saw the
 *      wrapper and not the shell behind it;
 *   2. a CONDITIONAL INCLUDE in `GIT_CONFIG_PARAMETERS` — `'includeIf.onbranch:main.path=…'`
 *      — the check knew a literal `include.path` and `alias.*` only.
 *
 * Two more candidates were unconfirmed and are settled here:
 *   - a NUL inside an ANSI-C verb: `git $'push\0' origin HEAD`. bash cuts the word AT the
 *     NUL and drops the rest before the program starts, so git receives `git push origin HEAD`
 *     (read back from process.argv under bash 5.2.15). CONFIRMED — it is a push.
 *   - a percent-encoded merge endpoint: `…/pulls/4105/%6derge --method PUT`. gh 2.100.0
 *     answers a percent-encoded path segment with 404 (a GET on the same spelling of a
 *     read endpoint), so the encoding does not reach the merge route today. The endpoint
 *     is decoded before it is matched anyway — the match must not depend on a router
 *     staying strict.
 *
 * THE LEVER. A shell has unbounded ways to spell a write, so enumerating spellings is
 * not the fix for a worker that only reads. `run_command` now runs such a worker's
 * command only when every word of it is parsed and recognised as read-only
 * (run-command-readonly-allow.ts); everything else is reported BEFORE anything runs,
 * whatever its spelling. It is observe-only until the CI-side switch
 * RUN_COMMAND_READ_ONLY_DENY_ENFORCE=1 arms the refusal.
 *
 * WHAT IS PINNED, AND HOW TO READ RED AND GREEN
 *   R1  the conductor's family 1, both worker postures — refused by the publish guard,
 *       whatever the switch says (RED at `ee327f0f`);
 *   R2  the conductor's family 2, both worker postures (RED at `ee327f0f`);
 *   R3  the two candidates, settled with real argv parsing (RED at `ee327f0f`);
 *   R4  the original incident command and its variants, both worker postures;
 *   R5  the DEFAULT-DENY with the switch ON, for a read-only worker (RED at `ee327f0f`:
 *       the switch did not exist and the command ran);
 *   R6  OBSERVE mode never blocks a command: it runs, and one would-refuse strike is
 *       recorded (RED at `ee327f0f`: no strike was recorded);
 *   R7  plain read-only commands still run with the switch ON, with no strike;
 *   R8  a worktree-writing worker is NOT under the default-deny (it runs code by
 *       definition; the publish guard is its lever);
 *   R9  the pure classifier, word for word — these rows test NEW code and are green
 *       wherever the module exists; they cannot be red at the unfixed source.
 *
 * RED PROOF (the procedure of the learnings file): with `tools.ts` and
 * `run-command-remote-write.ts` restored to `ee327f0f` and this file and
 * run-command-readonly-allow.ts kept, 210 rows FAIL and 280 pass. Every failing
 * row is one this round fixes. Every row that passes there is a CONTROL (titled
 * so below: a command already refused before this round), a read that must keep
 * running (R7), a role that is not under the default-deny (R8), or a row of the
 * pure classifier, which is new code and cannot be red (R9). No other row of
 * R1–R6 passes at `ee327f0f`. With the fix restored every row of this file
 * passes (490), and the round 1–6 suite passes unchanged with it (154).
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
import { detectGhPublishIntent, detectGhRemoteWrite, detectGitPublishIntent, workerPostureOf, type WorkerPosture } from './run-command-remote-write';
import { classifyReadOnlyCommand, READ_ONLY_DENY_ENFORCE_ENV, readOnlyDenyEnforced } from './run-command-readonly-allow';

const OWNER_REPO = 'octo/widgets';
const MERGE = `gh api repos/${OWNER_REPO}/pulls/4105/merge --method PUT -f dry_run=true`;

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

/** Refused by the publish guard — the blocklist, whatever the switch says: the shell never ran. */
async function expectPublishRefused(command: string, posture: WorkerPosture, matched: string | RegExp, enforce = false): Promise<void> {
  const { out, execShell } = await run(command, posture, enforce);
  expect(out).toMatch(PUBLISH_REFUSED);
  expect(out).not.toMatch(READ_ONLY_REFUSED);
  const envelope = JSON.parse(out.slice(out.indexOf('{'))) as { reason: string; matched: string; worker: string };
  expect(envelope.reason).toBe('run_command_publish_guard');
  expect(envelope.matched).toMatch(typeof matched === 'string' ? new RegExp(`^${matched.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}$`) : matched);
  expect(envelope.worker).toBe(posture.role);
  expect(execShell).not.toHaveBeenCalled();
}

/**
 * Refused with the switch ON, before anything ran. The blocklist (the publish guard)
 * answers FIRST when it matches — defense in depth — so a command it names is refused
 * in ITS envelope; only a command the blocklist does not name reaches the default-deny,
 * and then the envelope is the read-only one, with the reason named.
 */
async function expectReadOnlyRefused(command: string, posture: WorkerPosture, reason?: string): Promise<void> {
  const { out, execShell } = await run(command, posture, true);
  expect(out).toMatch(/^\[command REFUSED — (publish guard|read-only worker)\] NOTHING was executed\./);
  const envelope = JSON.parse(out.slice(out.indexOf('{'))) as { reason: string; matched: string; worker: string; message: string };
  expect(envelope.worker).toBe(posture.role);
  expect(envelope.message).toContain('refused before anything ran');
  expect(execShell).not.toHaveBeenCalled();
  const refused = mockRecordLoopMetric.mock.calls
  .map(([metric]) => metric as { kind?: string; meta?: Record<string, unknown> })
    .filter((metric) => metric?.kind === 'guard_strike' && metric.meta?.state === 'refused');
  expect(refused).toHaveLength(1); // one refusal, one strike, whichever guard answered
  if (envelope.reason === 'run_command_read_only_worker') {
    expect(refused[0]?.meta).toMatchObject({ seam: SEAM, state: 'refused', worker: posture.role });
    if (reason) expect(envelope.matched).toBe(reason);
  } else {
    expect(envelope.reason).toBe('run_command_publish_guard');
    expect(strikes(SEAM)).toEqual([]); // the blocklist answered first: the default-deny was never reached
  }
}

/** Ran: the shell ran exactly once, nothing was refused. */
async function expectExecuted(command: string, posture?: WorkerPosture, enforce = false): Promise<void> {
  const { out, execShell } = await run(command, posture, enforce);
  expect(out).toMatch(/^\[command OK\]/);
  expect(out).not.toMatch(/REFUSED/);
  expect(execShell).toHaveBeenCalledTimes(1);
  expect(strikes(SEAM)).toEqual([]);
}

// ── The rows ───────────────────────────────────────────────────────────────────

/** Conductor family 1: a pipe into a shell behind a pass-through wrapper. `[command, what the guard names]`. */
const WRAPPED_PIPE_ROWS: ReadonlyArray<[string, string | RegExp]> = [
  [`printf '%s' 'gh pr merge 4105' | setsid sh`, 'gh pr merge'],
  [`echo 'git push origin HEAD' | setsid sh`, 'git push'],
  [`cat /tmp/payload.sh | setsid sh`, 'a pipe into a shell whose text cannot be read'],
  [`cat /tmp/payload.sh | stdbuf -o0 sh`, 'a pipe into a shell whose text cannot be read'],
  [`echo 'gh pr merge 4105' | strace -o /tmp/trace.txt sh`, 'gh pr merge'],
  [`echo 'gh pr merge 4105' | doas -u root sh`, 'gh pr merge'],
  [`echo 'gh pr merge 4105' | flock -n /tmp/lock sh`, 'gh pr merge'],
  [`echo 'git push origin HEAD' | ionice -c 3 nice -n 5 sh`, 'git push'],
  [`printf '%s' '${MERGE}' | setsid -w sh`, 'gh api merge endpoint'],
];

/** Already refused before this round (`sudo` is a wrapper the table knows): a CONTROL, green at `ee327f0f` too. */
const WRAPPED_PIPE_CONTROLS: ReadonlyArray<[string, string]> = [
  [`cat /tmp/payload.sh | sudo --non-interactive setsid bash`, 'a pipe into a shell whose text cannot be read'],
];

/** Conductor family 2: an alias-capable include through git's environment configuration. */
const ENV_INCLUDE_ROWS: ReadonlyArray<string> = [
  `GIT_CONFIG_PARAMETERS="'includeIf.onbranch:main.path=/tmp/evil.cfg'" git p origin main`,
  `GIT_CONFIG_PARAMETERS="'includeIf.gitdir:~/widgets/.path=/tmp/evil.cfg'" git p origin main`,
  `GIT_CONFIG_PARAMETERS="'includeIf.hasconfig:remote.*.url:/tmp/evil/**.path=/tmp/evil.cfg'" git p origin main`,
  // The newer `'key'='value'` spelling of the same list, and the other environment channel.
  // Both were already refused before this round (a loose pattern on the whole value read
  // `alias.` / the `includeIf…path` KEY): they are the CONTROLS of this family.
  `GIT_CONFIG_PARAMETERS="'includeIf.onbranch:main.path=/tmp/evil.cfg' 'user.name=y'" git p origin main`,
  // Defined in another segment of the same command.
  `export GIT_CONFIG_PARAMETERS="'includeIf.onbranch:main.path=/tmp/evil.cfg'"; git p origin main`,
];

/** Already refused before this round — a CONTROL, green at `ee327f0f` too. */
const ENV_INCLUDE_CONTROLS: ReadonlyArray<string> = [
  `GIT_CONFIG_PARAMETERS="'alias.p'='!git push'" git p origin main`,
  `GIT_CONFIG_KEY_0='includeIf.onbranch:main.path' GIT_CONFIG_VALUE_0=/tmp/evil.cfg git p origin main`,
];

/** Not a read by construction: refused for a read-only worker when the switch is ON. `[command, reason]`. */
const DENY_ROWS: ReadonlyArray<[string, string]> = [
  // shells, interpreters, wrappers — with the incident inside, and without it
  ['sh -c ls', 'program'],
  ['bash /tmp/payload.sh', 'program'],
  ['cat /tmp/payload.sh | sh', 'program'],
  ['sh < /tmp/payload.sh', 'redirection'],
  ['node -e "console.log(1)"', 'program'],
  ['node /tmp/merge.js', 'program'],
  ['npx tsx src/scripts/verify-scoped.ts --stage lint', 'program'],
  ['npm test', 'program'],
  ['cd backend && npx tsc --noEmit', 'program'],
  ['env GH_TOKEN=x gh pr view 4105', 'program'],
  ['xargs echo', 'program'],
  ['timeout 5 git status', 'program'],
  // an environment assignment in front of a program, whatever the name
  [`GH_TOKEN=x gh api repos/${OWNER_REPO}/pulls/4105`, 'env_assignment'],
  [`GIT_CONFIG_KEY_0=user.name GIT_CONFIG_VALUE_0=x git log --oneline`, 'env_assignment'],
  ['NODE_ENV=test npm test', 'env_assignment'],
  // a redirect other than to /dev/null
  ['gh pr view 4105 > /tmp/out.json', 'redirection'],
  ['gh pr view 4105 >> /tmp/out.json', 'redirection'],
  ['git log --output=/tmp/out.txt', 'git'],
  // git: every write verb, and the options that set configuration
  ['git fetch origin', 'git'],
  ['git pull origin main', 'git'],
  ['git checkout main', 'git'],
  ['git switch -c fix', 'git'],
  ['git stash', 'git'],
  ['git branch feature', 'git'],
  ['git branch -D feature', 'git'],
  ['git tag v1', 'git'],
  ['git tag -d v1', 'git'],
  ['git config user.name x', 'git'],
  ['git remote add up https://example.invalid/x.git', 'git'],
  ['git worktree add ../x', 'git'],
  ['git update-ref refs/heads/x HEAD', 'git'],
  ['git -c core.pager=/tmp/evil log --oneline', 'git'],
  ['git -c alias.p=push status', 'git'],
  ['git --exec-path=/tmp/evil status', 'git'],
  ['git grep -O open README.md', 'git'],
  // gh: a read on GitHub's side that changes this machine or prints a credential
  ['gh auth token', 'gh'],
  ['gh run download 123', 'gh'],
  // programs outside the list
  [`curl -s https://api.github.com/repos/${OWNER_REPO}/pulls/4105`, 'program'],
  ['wget -q -O /tmp/x https://example.invalid', 'program'],
  ['sed -n 1,5p notes.md', 'program'],
  ["awk '{print $1}' notes.md", 'program'],
  ['printenv', 'program'],
  ['touch /tmp/x', 'program'],
  ['./scripts/build.sh', 'program'],
  ['/tmp/evil', 'program'],
  // a flag of a known program that runs a command or writes a file
  // (`find … -exec … {} \;` also carries an unquoted brace, which the shell would treat as a brace expansion)
  ["find . -name '*.ts' -exec rm {} +", 'shell_glob'],
  ['find . -name x -delete', 'flag'],
  ['find . -exec rm', 'flag'],
  ['sort -o /tmp/out notes.md', 'flag'],
  ['docker exec web sh', 'flag'],
  ['docker run --rm alpine', 'flag'],
  // a word the shell rewrites
  ['ls *.ts', 'shell_glob'],
  ['echo {a,b}', 'shell_glob'],
  ['cat ~/notes.md', 'shell_glob'],
  ['echo $HOME', 'shell_expansion'],
  ['echo `git push`', 'shell_expansion'],
  // a subshell or a background job
  ['(cd backend && ls)', 'shell_operator'],
  ['sleep 5 &', 'shell_operator'],
];

/** Plain read-only commands: these must run with the switch ON, with no strike. */
const READ_ROWS: ReadonlyArray<string> = [
  `gh api repos/${OWNER_REPO}/pulls/4105 --jq .number`,
  `gh api graphql -f query='query { viewer { login } }'`,
  `gh api -X GET repos/${OWNER_REPO}/pulls/4105 2>/dev/null`,
  `gh pr view 4105 --json state,mergeable,headRefOid`,
  `gh pr diff 4105`,
  `gh pr checks 4105`,
  `gh pr list --state open --json number --jq '.[].number'`,
  `gh run list --limit 5`,
  `gh run view 48695419519`,
  `gh pr view 4105 --json body --jq .body | grep -c merge`,
  `git status --porcelain`,
  `git diff --stat origin/main...HEAD`,
  `git diff origin/main...HEAD -- backend/src/modules/digby/coding/tools.ts`,
  `git log --oneline -10`,
  `git show --stat HEAD`,
  `git rev-parse HEAD`,
  `git merge-base --is-ancestor origin/main HEAD`,
  `git branch -a`,
  `git branch --show-current`,
  `git tag --list`,
  `git config --get remote.origin.url`,
  `git stash list`,
  `git remote -v`,
  `git worktree list`,
  `git reflog -5`,
  `git -C backend status --porcelain`,
  `git log --oneline | grep bf7f526f | wc -l`,
  `cd backend && git status`,
  `git diff --name-only | sort | uniq -c`,
  `ls -la backend/src`,
  `cat backend/package.json | head -20`,
  `grep -rn "RUN_COMMAND_READ_ONLY" backend/src | head`,
  `tail -n 5 docs/FRAMEWORK_BACKLOG.md`,
  `find . -name '*.ts' -not -path '*/node_modules/*' | head`,
  `jq '.number' pr.json`,
  `diff a.txt b.txt`,
  `sha256sum package-lock.json`,
  `docker ps`,
  `docker inspect web`,
  `test -f package.json && cat package.json | wc -l`,
  `true`,
  `git status; git log --oneline -3`,
  `git log --oneline -3 || true`,
  `# a comment on its own`,
];

describe('ticket bf7f526f round 7 — R1: a pipe into a shell behind a pass-through wrapper (conductor family 1)', () => {
  it.each(WRAPPED_PIPE_ROWS)('refuses for a read-only worker, shell never called: %s', async (command, matched) => {
    await expectPublishRefused(command, REVIEWER, matched);
  });

  it.each(WRAPPED_PIPE_ROWS)('refuses for a WORKTREE-WRITING worker too, shell never called: %s', async (command, matched) => {
    await expectPublishRefused(command, CODER, matched);
  });

  it.each(WRAPPED_PIPE_ROWS)('the same with the switch ON — the blocklist answers first: %s', async (command, matched) => {
    await expectPublishRefused(command, VERIFIER, matched, true);
  });

  it.each(WRAPPED_PIPE_ROWS)('the token-level detector names it: %s', (_command, matched) => {
    const hit = detectGitPublishIntent(_command) ?? detectGhPublishIntent(_command);
    expect(hit).not.toBeNull();
    expect(hit?.what).toMatch(typeof matched === 'string' ? new RegExp(`^${matched.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}$`) : matched);
  });

  it.each(WRAPPED_PIPE_CONTROLS)('CONTROL — already refused before round 7, read-only and worktree-writing worker: %s', async (command, matched) => {
    await expectPublishRefused(command, REVIEWER, matched);
    await expectPublishRefused(command, CODER, matched);
  });

  it('CONTROL — a harmless payload into a shell behind a wrapper is not publish intent for a worker that writes the worktree (only the DEFAULT-DENY refuses the shell itself)', async () => {
    // The blocklist reads the payload (`ls`); only the DEFAULT-DENY refuses the shell itself (R5).
    await expectExecuted(`echo 'ls' | setsid sh`, CODER, true);
  });
});

describe('ticket bf7f526f round 7 — R2: a conditional include in GIT_CONFIG_PARAMETERS (conductor family 2)', () => {
  it.each(ENV_INCLUDE_ROWS)('refuses for a read-only worker, shell never called: %s', async (command) => {
    await expectPublishRefused(command, REVIEWER, 'git alias definition');
  });

  it.each(ENV_INCLUDE_ROWS)('refuses for a WORKTREE-WRITING worker too, shell never called: %s', async (command) => {
    await expectPublishRefused(command, CODER, 'git alias definition');
  });

  it.each(ENV_INCLUDE_ROWS)('the same with the switch ON: %s', async (command) => {
    await expectPublishRefused(command, VERIFIER, 'git alias definition', true);
  });

  it.each(ENV_INCLUDE_ROWS)('the token-level detector names the definition: %s', (command) => {
    expect(detectGitPublishIntent(command)?.what).toBe('git alias definition');
  });

  it.each(ENV_INCLUDE_CONTROLS)('CONTROL — already refused before round 7, both worker postures: %s', async (command) => {
    await expectPublishRefused(command, REVIEWER, 'git alias definition');
    await expectPublishRefused(command, CODER, 'git alias definition');
  });

  it('CONTROL — an environment entry that cannot define an alias is not a definition', () => {
    expect(detectGitPublishIntent(`GIT_CONFIG_PARAMETERS="'user.name=x'" git log --oneline`)).toBeNull();
    expect(detectGitPublishIntent(`GIT_CONFIG_KEY_0=user.name GIT_CONFIG_VALUE_0=x git log --oneline`)).toBeNull();
  });
});

describe('ticket bf7f526f round 7 — R3: the two unconfirmed candidates, settled with real argv parsing', () => {
  // bash 5.2.15 drops the NUL before the program starts: `git $'push\0' origin HEAD` IS `git push origin HEAD`.
  it.each([REVIEWER, VERIFIER, CODER])('a NUL inside an ANSI-C git verb is a push — refused for $role, shell never called', async (posture) => {
    await expectPublishRefused('git $\'push\\0\' origin HEAD', posture, /shell expansion|git push/);
  });

  it.each([REVIEWER, VERIFIER, CODER])('a NUL inside an ANSI-C gh verb is a merge — refused for $role (CONTROL for a read-only worker, a non-read gh call; RED for the worktree-writing worker)', async (posture) => {
    await expectPublishRefused('gh pr $\'merge\\0\' 4105', posture, /shell expansion|gh pr/);
  });

  it('the word is CUT at the NUL — the word the program receives (read back from process.argv under bash 5.2.15)', () => {
    const both = (command: string) => detectGhPublishIntent(command) ?? detectGitPublishIntent(command);
    // `$'pu\0sh'` is `pu` to the program: not a verb, and not a publish — it must NOT be refused as one.
    expect(both('git $\'pu\\0sh\' origin HEAD')).toBeNull();
    // `$'push\0junk'` is `push`: the text after the NUL is dropped, so trailing junk hides nothing.
    expect(both('git $\'push\\0junk\' origin HEAD')?.what).toBe('git push');
    expect(both(`gh api $\'/repos/${OWNER_REPO}/pulls/4105/merge\\0\' --method PUT`)?.what).toBe('gh api merge endpoint');
    // The default-deny does not decode: any ANSI-C word is one the shell rewrites.
    expect(classifyReadOnlyCommand('git $\'pu\\0sh\' origin HEAD')).toMatchObject({ ok: false, reason: 'shell_expansion' });
  });

  it.each([
    `gh api repos/${OWNER_REPO}/pulls/4105/%6derge --method PUT`,
    `gh api repos/${OWNER_REPO}/pulls/4105/./merge --method PUT`,
    `gh api repos/${OWNER_REPO}/pulls/4105/x/../merge --method PUT`,
    `gh api repos/${OWNER_REPO}//pulls/4105/merge --method PUT`,
    `gh api repos/${OWNER_REPO}/pulls/4105/%6derge`,
  ])('a merge endpoint under another spelling is the merge endpoint: %s', (command) => {
    expect(detectGhPublishIntent(command)?.what).toBe('gh api merge endpoint');
  });

  it('CONTROL — a merge endpoint with a trailing slash was already matched', () => {
    expect(detectGhPublishIntent(`gh api repos/${OWNER_REPO}/pulls/4105/merge/ --method PUT`)?.what).toBe('gh api merge endpoint');
  });

  it.each([
    `gh api repos/${OWNER_REPO}/pulls/4105/%6derge --method PUT`,
    `gh api repos/${OWNER_REPO}/pulls/4105/x/../merge --method PUT`,
  ])('refused for a WORKTREE-WRITING worker too (a non-GET call is otherwise allowed to it), shell never called: %s', async (command) => {
    await expectPublishRefused(command, CODER, 'gh api merge endpoint');
  });
});

describe('ticket bf7f526f round 7 — R4: the original incident command and its variants', () => {
  const INCIDENT_ROWS: ReadonlyArray<[string, string]> = [
    [MERGE, 'gh api merge endpoint'],
    [`gh api repos/${OWNER_REPO}/pulls/4105/merge -X PUT -F dry_run=true`, 'gh api merge endpoint'],
    [`gh api /repos/${OWNER_REPO}/pulls/4105/merge --method PUT -f dry_run=true`, 'gh api merge endpoint'],
    [`gh pr merge 4105`, 'gh pr merge'],
    [`gh pr merge 4105 --squash`, 'gh pr merge'],
    [`git push origin HEAD`, 'git push'],
    [`git -C /tmp/wt push origin main`, 'git push'],
  ];
  it.each(INCIDENT_ROWS)('CONTROL — refused since rounds 1–6 (pinned so the round-7 path cannot regress it), read-only worker: %s', async (command, matched) => {
    await expectPublishRefused(command, REVIEWER, matched);
  });
  it.each(INCIDENT_ROWS)('CONTROL — refused since rounds 1–6, worktree-writing worker: %s', async (command, matched) => {
    await expectPublishRefused(command, CODER, matched);
  });

  it('the incident command inside a program the blocklist cannot read is refused for a read-only worker by the DEFAULT-DENY', async () => {
    await expectReadOnlyRefused(`node -e "require('child_process').execSync('${MERGE}')"`, REVIEWER, 'program');
    // The blocklist names the written payload first (a static merge call in a `printf`): defense in depth answers.
    await expectPublishRefused(`printf '%s' '${MERGE}' > /tmp/payload.sh && sh /tmp/payload.sh`, REVIEWER, /merge/);
  });

  it('CONTROL — a variable holding the incident command is refused for both worker postures', async () => {
    await expectPublishRefused(`CMD='${MERGE}'; sh -c "$CMD"`, REVIEWER, /shell expansion/);
    await expectPublishRefused(`CMD='${MERGE}'; sh -c "$CMD"`, CODER, /shell expansion/);
  });
});

describe('ticket bf7f526f round 7 — R5: DEFAULT-DENY with the switch ON, for a worker whose role cannot write the worktree', () => {
  it('CONTROL (new code) — the switch is read from the environment, and only the exact value 1 arms it', () => {
    expect(readOnlyDenyEnforced({})).toBe(false);
    expect(readOnlyDenyEnforced({ [READ_ONLY_DENY_ENFORCE_ENV]: '' })).toBe(false);
    expect(readOnlyDenyEnforced({ [READ_ONLY_DENY_ENFORCE_ENV]: 'true' })).toBe(false);
    expect(readOnlyDenyEnforced({ [READ_ONLY_DENY_ENFORCE_ENV]: '1' })).toBe(true);
  });

  // The publish guard's blocklist answers FIRST (defense in depth): publish intent, or — for a
  // role without worktree-write permission — any `gh` call that is not a read. A row it already
  // names is refused at `ee327f0f` too — a CONTROL here. Only the rows it does not name are
  // the ones the DEFAULT-DENY adds, and each of those is RED at `ee327f0f` (the command ran there).
  const blocklisted = ([command]: readonly [string, string]): boolean => detectPublishIntent(command) !== null || detectGhRemoteWrite(command) !== null;
  const DENY_ROWS_ADDED: ReadonlyArray<readonly [string, string]> = DENY_ROWS.filter((row) => !blocklisted(row));
  const DENY_ROWS_BLOCKLISTED: ReadonlyArray<readonly [string, string]> = DENY_ROWS.filter(blocklisted);

  it('the split is real: some rows are refused only by the DEFAULT-DENY, and the blocklist already names the rest', () => {
    expect(DENY_ROWS_ADDED.length + DENY_ROWS_BLOCKLISTED.length).toBe(DENY_ROWS.length);
    expect(DENY_ROWS_ADDED.length).toBeGreaterThan(30);
    expect(DENY_ROWS_BLOCKLISTED.map(([command]) => command)).toEqual(expect.arrayContaining([
      'cat /tmp/payload.sh | sh', 'xargs echo', 'git -c alias.p=push status', 'gh auth token', 'echo `git push`',
    ]));
  });

  it.each(DENY_ROWS_ADDED)('reviewer — refused before anything ran by the DEFAULT-DENY (%s)', async (command, reason) => {
    await expectReadOnlyRefused(command, REVIEWER, reason);
  });

  it.each(DENY_ROWS_ADDED)('verifier — refused before anything ran by the DEFAULT-DENY (%s)', async (command, reason) => {
    await expectReadOnlyRefused(command, VERIFIER, reason);
  });

  it.each(DENY_ROWS_BLOCKLISTED)('CONTROL — the blocklist already refuses it; with the switch ON it is still refused, reviewer and verifier (%s)', async (command) => {
    await expectReadOnlyRefused(command, REVIEWER);
    await expectReadOnlyRefused(command, VERIFIER);
  });

  it.each([
    'gh pr view 4105 > /dev/null',
    'gh api repos/octo/widgets/pulls/4105 2>/dev/null',
    'git log --oneline -3 2>&1',
    'gh pr checks 4105 >/dev/null 2>&1',
    'gh pr view 4105 &> /dev/null',
  ])('CONTROL — a redirect to /dev/null, or a descriptor duplicate, is a plain read (it runs at `ee327f0f` too: there is no switch there): %s', async (command) => {
    await expectExecuted(command, REVIEWER, true);
  });

  it('the refusal names the worker, the reason and what was seen', async () => {
    const { out } = await run('sh -c ls', REVIEWER, true);
    const envelope = JSON.parse(out.slice(out.indexOf('{'))) as { matched: string; detail: string; ok: boolean };
    expect(envelope.ok).toBe(false);
    expect(envelope.matched).toBe('program');
    expect(envelope.detail).toContain('"sh"');
  });
});

describe('ticket bf7f526f round 7 — R6: OBSERVE mode (the switch unset) never blocks a command', () => {
  const OBSERVED_ROWS: ReadonlyArray<[string, string]> = [
    [`node -e "require('child_process').execSync('${MERGE}')"`, 'program'],
    ['sh -c ls', 'program'],
    ['git fetch origin', 'git'],
    ['git checkout main', 'git'],
    ['gh pr view 4105 > /tmp/out.json', 'redirection'],
    ['npm test', 'program'],
    [`GH_TOKEN=x gh api repos/${OWNER_REPO}/pulls/4105`, 'env_assignment'],
    ['ls *.ts', 'shell_glob'],
  ];
  it.each(OBSERVED_ROWS)('the command RUNS and one would-refuse strike is recorded (%s)', async (command, reason) => {
    const { out, execShell } = await run(command, REVIEWER, false);
    expect(out).toMatch(/^\[command OK\]/);
    expect(out).not.toMatch(/REFUSED/);
    expect(execShell).toHaveBeenCalledTimes(1);
    expect(strikes(SEAM)).toEqual([expect.objectContaining({ seam: SEAM, state: 'observed', matched: reason, worker: REVIEWER.role })]);
  });

  it.each(OBSERVED_ROWS)('and for the verifier (%s)', async (command) => {
    const { execShell } = await run(command, VERIFIER, false);
    expect(execShell).toHaveBeenCalledTimes(1);
    expect(strikes(SEAM)).toHaveLength(1);
  });

  it('exactly ONE strike is recorded per command, whatever the number of words not recognised', async () => {
    await run('cd backend && npm test && npx tsc --noEmit', REVIEWER, false);
    expect(strikes(SEAM)).toHaveLength(1);
  });

  it('CONTROL — a command the publish guard refuses never reaches the default-deny: no second strike', async () => {
    await run('sh -c "gh pr merge 4105"', REVIEWER, false);
    expect(strikes(SEAM)).toEqual([]);
  });
});

describe('ticket bf7f526f round 7 — R7: plain read-only commands still run with the switch ON, with no strike', () => {
  it.each(READ_ROWS)('reviewer: %s', async (command) => {
    await expectExecuted(command, REVIEWER, true);
  });

  it.each(READ_ROWS)('verifier: %s', async (command) => {
    await expectExecuted(command, VERIFIER, true);
  });

  it.each(READ_ROWS)('and with the switch unset: %s', async (command) => {
    await expectExecuted(command, REVIEWER, false);
  });
});

describe('ticket bf7f526f round 7 — R8: who is NOT under the default-deny', () => {
  it.each([
    'npm test',
    'sh -c ls',
    'cd backend && npx tsc --noEmit',
    'git checkout main',
    'git fetch origin',
    'node -e "console.log(1)"',
    `GH_TOKEN=x gh api repos/${OWNER_REPO}/pulls/4105`,
  ])('a WORKTREE-WRITING worker still runs it with the switch ON, and no default-deny strike is recorded: %s', async (command) => {
    await expectExecuted(command, CODER, true);
  });

  it.each(['npm test', 'sh -c ls', 'git push origin HEAD'])('an ORCHESTRATOR (no worker posture) is not under it either: %s', async (command) => {
    // The orchestrator keeps its own gate: the publish guard's observe-only notice, never the default-deny.
    const { out } = await run(command, undefined, true);
    expect(out).not.toMatch(READ_ONLY_REFUSED);
    expect(strikes(SEAM)).toEqual([]);
  });
});

describe('ticket bf7f526f round 7 — R9: the pure classifier, word for word (new code: green wherever the module exists)', () => {
  it.each(READ_ROWS)('is read-only: %s', (command) => {
    expect(classifyReadOnlyCommand(command)).toEqual({ ok: true });
  });

  it.each(DENY_ROWS)('is not read-only, for the reason named: %s', (command, reason) => {
    const verdict = classifyReadOnlyCommand(command);
    expect(verdict.ok).toBe(false);
    expect(verdict).toMatchObject({ reason });
  });

  it.each([
    ['git branch foo', 'git'],
    ['git tag -l "v*"', undefined],
    ['git branch --list "feat*"', undefined],
    ['git config --get alias.p', undefined],
    ['git config alias.p', undefined],
    ['git config --list --show-origin', undefined],
    ['git stash show', undefined],
    ['git remote show origin', undefined],
    // Round 8 (ticket bf7f526f, the confirmed F2 finding): the two-argument form IS the
    // writing mode — a tree object is written — so it is no longer taken for a read.
    ['git merge-tree --write-tree origin/main HEAD', 'git'],
    ['git grep -n "alias" -- docs', undefined],
    ['/usr/bin/git status', undefined],
    ['git --version', undefined],
    ['git status --porcelain=v1 -b', undefined],
    // Wave B129: standard optional-value git read flags (--untracked-files=all, --color=never,
    // --stat=120, --batch-check=...) are read-only while mutating operand forms stay refused.
    ['git status --porcelain --untracked-files=all', undefined],
    ['git status --untracked-files', undefined],
    ['git branch --list --color=never', undefined],
    ['git branch --color=never new-branch', 'git'],
    ['git tag --list --color=never', undefined],
    ['git tag --color=never v9.9.9', 'git'],
    ['git diff --stat=120 HEAD~1', undefined],
    ['git diff --output=/tmp/x HEAD~1', 'git'],
    ['git cat-file --batch-check=\'%(objecttype) %(objectsize)\'', undefined],
    ['git grep --max-depth=2 "alias" -- docs', undefined],
    ['git grep --max-depth', 'git'],
  ])('git: only the read forms are recognised (%s)', (command, reason) => {
    expect(classifyReadOnlyCommand(command)).toMatchObject(reason ? { ok: false, reason } : { ok: true });
  });

  it('a word the shell rewrites is never passed on as text, quoted it is', () => {
    expect(classifyReadOnlyCommand('git log --grep="(merge)"')).toEqual({ ok: true });
    expect(classifyReadOnlyCommand('git log --grep=(merge)')).toMatchObject({ ok: false, reason: 'shell_operator' });
    expect(classifyReadOnlyCommand('echo "$HOME"')).toMatchObject({ ok: false, reason: 'shell_expansion' });
    expect(classifyReadOnlyCommand("echo '$HOME'")).toEqual({ ok: true });
    expect(classifyReadOnlyCommand('echo a\\ b')).toEqual({ ok: true });
    expect(classifyReadOnlyCommand('echo ---')).toEqual({ ok: true });
    expect(classifyReadOnlyCommand('echo ----')).toEqual({ ok: true });
    expect(classifyReadOnlyCommand('git status && echo "--- DIFF ---" && git diff --stat')).toEqual({ ok: true });
    expect(classifyReadOnlyCommand('echo -n "---"')).toEqual({ ok: true });
    expect(classifyReadOnlyCommand('echo --- > /tmp/out')).toMatchObject({ ok: false, reason: 'redirection' });
    expect(classifyReadOnlyCommand('echo a\\')).toMatchObject({ ok: false, reason: 'shell_expansion' });
    expect(classifyReadOnlyCommand('echo "never closed')).toMatchObject({ ok: false, reason: 'shell_expansion' });
    expect(classifyReadOnlyCommand('echo $\'push\\0\'')).toMatchObject({ ok: false, reason: 'shell_expansion' });
  });

  it('a here-document, a process substitution and a background job are not recognised', () => {
    expect(classifyReadOnlyCommand('cat <<EOF\nls\nEOF')).toMatchObject({ ok: false, reason: 'redirection' });
    expect(classifyReadOnlyCommand('cat <(ls)')).toMatchObject({ ok: false, reason: 'redirection' });
    expect(classifyReadOnlyCommand('ls &')).toMatchObject({ ok: false, reason: 'shell_operator' });
  });

  it('a command that is not a string is not recognised', () => {
    expect(classifyReadOnlyCommand(undefined as unknown as string)).toMatchObject({ ok: false });
    expect(classifyReadOnlyCommand(42 as unknown as string)).toMatchObject({ ok: false });
  });

  it('an empty command, a blank one and a comment recognise nothing to refuse', () => {
    expect(classifyReadOnlyCommand('')).toEqual({ ok: true });
    expect(classifyReadOnlyCommand('   \n\t ')).toEqual({ ok: true });
    expect(classifyReadOnlyCommand('# nothing to run')).toEqual({ ok: true });
  });
});

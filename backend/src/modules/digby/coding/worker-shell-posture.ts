/**
 * Digby Code — a read-only worker's shell posture (ticket 9ef3f477).
 *
 * PURE: no I/O, no logger, no token lookup. It is its own module and NOT part of
 * session-credentials.ts on purpose. About 190 agent-loop test files stub
 * `./session-credentials` — to skip the credential-gather I/O — with a factory
 * that names only that module's exports, and the agent loop is the code under
 * test there. A loop-time export reached through that module is `undefined`
 * under every one of those tests: an early draft (2ea93944) called
 * `shellCredentialEnvFor` through it and failed 189 test files in all four CI
 * shards with `TypeError: … shellCredentialEnvFor is not a function`. The
 * posture decision has nothing to do with the gather, so it must not sit behind
 * the gather's test double: the loop imports it from HERE, and those tests run
 * the REAL decision. (A test that wants to stub it stubs THIS module, by name.)
 *
 * The gather itself — `gatherSessionCredentialEnv`, `credentialEnvNote` — stays
 * in session-credentials.ts.
 */

import { GH_KIT_ENV_KEYS, PLATFORM_RAW_CRED_KEYS } from './credential-proxy';

/**
 * Ticket 9ef3f477 — the WORKER's posture in the shell-credential decision.
 *
 * WHY: `gatherSessionCredentialEnv` runs ONCE per session run and its env rides
 * EVERY `execShell` call of that run — the orchestrator's and each delegated
 * worker's alike. A read-only worker (reviewer / verifier / explorer …: its role
 * can neither write the worktree nor publish) therefore inherited the parent's
 * write-scoped GitHub token, and a read-only reviewer merged a production PR with
 * `gh api …/merge --method PUT` from its shell (ticket bf7f526f). A command
 * classifier is defense-in-depth only: any gap re-exposes the write while the
 * token itself can authenticate. The hard guarantee is that the shell HAS NO
 * SUCH CREDENTIAL.
 *
 * WHAT IS WITHHELD, and why the whole platform block rather than GitHub alone:
 * the credential-proxy capability is ONE token for every provider and carries no
 * scope (its claims are session + user + expiry only), so it cannot be narrowed
 * to reads — it is withheld whole. For parity between direct mode and proxy mode
 * the same rule withholds the raw platform tokens it stands in for. User-managed
 * CLI/API credentials are the user's own explicit per-key choices and stay,
 * except the four names the gh CLI authenticates from.
 *
 * WHAT THIS DOES NOT CLOSE (recorded, not hidden): a WRITER worker (coder /
 * editor) still carries the full credential env — this ticket's guarantee is the
 * read-only worker; a token that reaches the shared worktree env file or another
 * process of the same container by another route is out of the env's reach. The
 * shared worktree env file IS covered: a read-only worker evaluates it in a
 * credential-free subshell and imports only non-withheld names
 * (READ_ONLY_WORKER_ENV_FILE_PREFIX).
 */

/** The posture facts the credential decision reads off a worker's role. */
export interface WorkerShellPosture {
  writesWorktree: boolean;
  publish?: boolean;
}

/** True for a worker whose role may neither write the worktree nor publish. */
export function isReadOnlyWorkerPosture(posture: WorkerShellPosture | undefined | null): boolean {
  return !!posture && posture.writesWorktree !== true && posture.publish !== true;
}

/**
 * Every env name a read-only worker's shell never carries. The six raw platform
 * tokens, the credential-proxy block (capability, base, api list, git prompt),
 * the gh kit, and the names the gh CLI reads a token from. GIT_CONFIG_* entries
 * are withheld by pattern: they are the inline git credential helper (direct
 * mode) or the proxy rewrite + capability header (proxy mode).
 */
export const READ_ONLY_WORKER_WITHHELD_KEYS: readonly string[] = [
  ...PLATFORM_RAW_CRED_KEYS,
  'GH_ENTERPRISE_TOKEN', 'GITHUB_ENTERPRISE_TOKEN',
  'DIGBY_CREDENTIAL_PROXY', 'DIGBY_CREDENTIAL_PROXY_TOKEN', 'DIGBY_CREDENTIAL_PROXY_APIS',
  'GIT_TERMINAL_PROMPT',
  ...GH_KIT_ENV_KEYS,
  // Shell STARTUP HOOKS: BASH_ENV makes every later non-interactive bash source
  // an arbitrary file, which can re-export a credential after the prefix ran
  // (round-3 review). They are code, not settings — never carried.
  'BASH_ENV', 'ENV',
];

const GIT_CONFIG_ENV_KEY_RE = /^GIT_CONFIG_(?:COUNT|KEY_\d+|VALUE_\d+)$/;

/** True when `key` is withheld from a read-only worker's shell. */
export function isWithheldFromReadOnlyWorker(key: string): boolean {
  return READ_ONLY_WORKER_WITHHELD_KEYS.includes(key) || GIT_CONFIG_ENV_KEY_RE.test(key);
}

/**
 * The credential env of a READ-ONLY worker's shell: a copy of the run's env with
 * every platform credential removed. Pure; never mutates its input.
 */
export function readOnlyWorkerShellEnv(env: Record<string, string>): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [key, value] of Object.entries(env)) {
    if (!isWithheldFromReadOnlyWorker(key)) out[key] = value;
  }
  return out;
}

/**
 * The shell-credential env for one run, by posture. An orchestrator (no posture)
 * or a writer worker gets `env` itself back — the SAME object, so their shell is
 * byte-for-byte what it was. A read-only worker gets `readOnlyWorkerShellEnv`.
 */
export function shellCredentialEnvFor(
  env: Record<string, string>,
  posture: WorkerShellPosture | undefined | null,
): { env: Record<string, string>; scoped: boolean } {
  return isReadOnlyWorkerPosture(posture) ? { env: readOnlyWorkerShellEnv(env), scoped: true } : { env, scoped: false };
}

/**
 * Ticket 9ef3f477 — how a READ-ONLY worker's shell loads the shared worktree env
 * file (`$DIGBY_ENV`).
 *
 * That file is arbitrary shell code and it is shared by every command of the
 * worktree: a writer that misread the "persist an env var" advice could put
 * `export GITHUB_TOKEN=…` there, and anything that sources the file in the
 * worker's own shell then hands the token back to the worker this decision just
 * withheld it from. Un-setting afterwards is NOT enough (found by the independent
 * review of the first cut): bash cannot un-set a `readonly` variable, and a
 * function defined in the file can shadow `unset` itself.
 *
 * So a read-only worker never sources the file in its own shell. The file is
 * evaluated in a SUBSHELL whose environment is the worker's (no platform
 * credential in it), the subshell's exported variables are listed, and only
 * those whose names are neither withheld nor execution-altering
 * (READ_ONLY_ENV_FILE_SKIP_NAMES) are imported into the worker's shell. The
 * file's code does not run in the worker's shell (functions included), and a
 * withheld name stays absent whatever declaration it used (an EXPORTED readonly
 * variable included — bash lists it as `declare -rx`). Legitimate persisted
 * scalar variables (PATH additions, tool settings) are imported as plain exports,
 * as before; arrays never cross a process boundary and are not imported. Bash
 * only: no grep / sed to go missing.
 */
/**
 * Never imported from the env file into a read-only worker's shell, though they
 * are not credentials: each one changes how the worker's NEXT command executes
 * (round-4 review). PATH: the prefix already carries the standard tool dirs. A
 * credential-holding writer that controls the shared file can still aim these at
 * its own code in a writer's shell — that is not this boundary; the boundary is
 * that no such name reaches the read-only worker's shell from the file.
 */
export const READ_ONLY_ENV_FILE_SKIP_NAMES = [
  'PATH', 'SHELL', 'CDPATH', 'GLOBIGNORE', 'FIGNORE', 'PROMPT_COMMAND', 'PS4', 'INPUTRC',
  'GIT_SSH_COMMAND', 'GIT_SSH', 'GIT_ASKPASS', 'SSH_ASKPASS', 'GIT_EXEC_PATH', 'GIT_TEMPLATE_DIR',
  'GIT_CONFIG_GLOBAL', 'GIT_CONFIG_SYSTEM', 'GIT_CONFIG_NOSYSTEM', 'GH_CONFIG_DIR',
];
const WITHHELD_ENV_FILE_CASE = `${[...READ_ONLY_WORKER_WITHHELD_KEYS, ...READ_ONLY_ENV_FILE_SKIP_NAMES].join('|')}|GIT_CONFIG_COUNT|GIT_CONFIG_KEY_[0-9]*|GIT_CONFIG_VALUE_[0-9]*`;

export const READ_ONLY_WORKER_ENV_FILE_PREFIX = [
  'if [ -f "$DIGBY_ENV" ]; then ',
  // The subshell's environment is the worker's — no platform credential in it.
  '__dg_ro_env="$(bash -c \'. "$1" >/dev/null 2>&1; declare -px\' _ "$DIGBY_ENV" 2>/dev/null)"; ',
  // Parse each declaration by NAME, whatever its flags: bash lists an exported
  // readonly variable as `declare -rx`, so a filter keyed on the `declare -x`
  // prefix would let it through (round-2 review). The value is re-created as a
  // PLAIN export — no attribute is carried over.
  'while IFS= read -r __dg_ro_line; do ',
  'case "$__dg_ro_line" in "declare -"*) ;; *) continue ;; esac; ',
  '__dg_ro_rest="${__dg_ro_line#declare -}"; __dg_ro_rest="${__dg_ro_rest#* }"; __dg_ro_name="${__dg_ro_rest%%=*}"; ',
  'case "$__dg_ro_name" in ',
  WITHHELD_ENV_FILE_CASE, ') ;; ',                                  // withheld: never imported
  '"") ;; ',                                                         // blank line
  '*[!A-Za-z0-9_]*|[0-9]*) ;; ',                                    // not a plain identifier (exported functions, …)
  '*) case "$__dg_ro_rest" in *=\\(*) ;; ',                         // an array never crosses a process boundary; not imported
  '*) eval "export ${__dg_ro_rest}" 2>/dev/null ;; esac ;; ',       // legitimate scalar, re-created as a plain export
  'esac; done <<< "$__dg_ro_env"; ',
  'builtin unset __dg_ro_env __dg_ro_line __dg_ro_rest __dg_ro_name; fi; ',
].join('');

/**
 * Appended to a read-only worker's shell prefix, after the env-file import and
 * the gh kit prefix: belt-and-braces for a withheld name that reached the shell
 * by any other route. `builtin` so a same-named function cannot shadow it.
 */
export const READ_ONLY_WORKER_SHELL_UNSET = `builtin unset ${[
  ...READ_ONLY_WORKER_WITHHELD_KEYS,
  'GIT_CONFIG_COUNT', 'GIT_CONFIG_KEY_0', 'GIT_CONFIG_VALUE_0', 'GIT_CONFIG_KEY_1', 'GIT_CONFIG_VALUE_1',
].join(' ')} 2>/dev/null; `;
